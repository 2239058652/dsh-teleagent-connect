/**
 * TeleAgent 设置卡片。
 *
 * 卡片负责：粘贴 token 登录、显示账号与到期、积分余额、签到领取、
 * 模型清单开关、退出登录。
 *
 * 配色全部走 DSH 的主题变量 `--dsw-alias-*`，跟着浅色/深色主题变，不写死颜色。
 */

import type * as React from 'react'
import { useCallback, useEffect, useState } from 'react'

interface ModelInfo {
  id: string
  name?: string
  contextWindow: number
  maxTokens: number
  supportsImages: boolean
  creditsRate: number
  disabled: boolean
}

interface ProxyStateInfo {
  available: boolean
  baseUrl: string
  detail: string
  /** 服务端给出的针对性补救建议；缺失时退回通用提示 */
  hint?: string
  /** 可以手动拉起（懒加载还没启动，或上次拉起失败）→ 显示「立即拉起」按钮 */
  starter?: boolean
  /** 未就绪属于懒加载的预期状态（尚未使用过 TeleAgent 模型），用中性色而不是错误色 */
  lazy?: boolean
}

interface StatusResponse {
  signedIn: boolean
  accountId?: string
  accountName?: string
  phone?: string
  token?: string
  deviceId?: string
  installId?: string
  expiresAt?: number
  proxy?: ProxyStateInfo
  models: ModelInfo[]
}

interface BalanceInfo {
  balance?: number
  plan?: string
  activities: { name: string; remaining?: number; total?: number; expireDays?: number }[]
}

interface CheckinStatus {
  claimed?: boolean
  buttonText?: string
}

interface UsageInfo {
  taskCount?: number
  callCount?: number
  pointsUsed?: number
  pointsAdded?: number
}

interface WalletResponse {
  ok?: boolean
  balance?: BalanceInfo
  usage?: UsageInfo
  checkin?: CheckinStatus
  error?: string
}

const C = {
  bgLayer1: 'var(--dsw-alias-bg-layer-1, #ffffff)',
  bgLayer2: 'var(--dsw-alias-bg-layer-2, #f5f5f5)',
  borderL2: 'var(--dsw-alias-border-l2, #e5e5e5)',
  labelPrimary: 'var(--dsw-alias-label-primary, #171717)',
  labelSecondary: 'var(--dsw-alias-label-secondary, #737373)',
  labelTertiary: 'var(--dsw-alias-label-tertiary, #a3a3a3)',
  brand: 'var(--dsw-alias-brand-primary, #2563eb)',
  error: 'var(--dsw-alias-state-error-primary, #dc2626)',
  warn: 'var(--dsw-alias-state-warn-primary, #d97706)',
  success: 'var(--dsw-alias-state-business-primary, #15803d)',
  radiusSm: 'var(--dsw-radius-sm, 4px)',
  radiusMd: 'var(--dsw-radius-md, 8px)',
} as const

const MONO: React.CSSProperties = {
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
}

const CARD: React.CSSProperties = {
  background: C.bgLayer1,
  border: `1px solid ${C.borderL2}`,
  borderRadius: C.radiusMd,
  padding: 16,
  display: 'flex',
  flexDirection: 'column',
  gap: 14,
}

const LABEL: React.CSSProperties = {
  fontSize: 12,
  color: C.labelSecondary,
  marginBottom: 4,
}

const INPUT: React.CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  padding: '7px 10px',
  fontSize: 13,
  border: `1px solid ${C.borderL2}`,
  borderRadius: C.radiusSm,
  background: C.bgLayer1,
  color: C.labelPrimary,
  ...MONO,
}

/**
 * 按钮样式。
 *
 * ⚠ 不要用「品牌色背景 + 白色文字」：DSH 深色主题下 `--dsw-alias-brand-primary`
 *   本身是浅色（近白），白字压上去等于隐形（实测「粘贴 token 登录」按钮在深色
 *   模式下不可见）。改成描边式：品牌色做边框和文字，背景走主题层色，浅色/深色
 *   主题都保持对比度。
 */
function buttonStyle(primary: boolean): React.CSSProperties {
  return {
    padding: '7px 14px',
    fontSize: 13,
    borderRadius: C.radiusSm,
    cursor: 'pointer',
    fontWeight: primary ? 600 : 400,
    border: `1px solid ${primary ? C.brand : C.borderL2}`,
    background: primary ? C.bgLayer2 : C.bgLayer1,
    color: primary ? C.brand : C.labelPrimary,
  }
}

function humanLeft(ms: number): string {
  if (ms <= 0) return '已过期'
  const days = Math.floor(ms / 86_400_000)
  if (days >= 1) return `${days} 天`
  const hours = Math.floor(ms / 3_600_000)
  const minutes = Math.floor((ms % 3_600_000) / 60_000)
  return hours > 0 ? `${hours} 小时 ${minutes} 分` : `${minutes} 分`
}

function fmt(n: number): string {
  if (!Number.isFinite(n)) return '0'
  const whole = String(Math.trunc(Math.abs(n)))
  return `${n < 0 ? '-' : ''}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`
}

/** token 数的紧凑显示：1M / 256K / 65,536（整数千保留完整数字，避免 66K 这种误读）。 */
function formatWindow(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '-'
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000
    return `${millions >= 10 ? Math.round(millions) : Number(millions.toFixed(1))}M`
  }
  if (tokens % 1000 === 0 && tokens < 100_000) return `${tokens / 1000}K`
  return fmt(tokens)
}

/**
 * 模型的中文显示名。
 *
 * 目录里的 name 现在带着倍率后缀（「智能 · x0.6」，给选择器用）；表格里
 * 倍率单独一列，这里把后缀剥掉，否则一列里出现两次倍率。
 */
function displayNameOf(m: { id: string; name?: string }): string {
  const raw = m.name ?? ''
  // 目录 name 带展示后缀（「智能 · x0.6」给选择器、「… · 免费」给免费档），
  // 表格里倍率单独一列，剥掉后缀避免重复
  const idx = raw.lastIndexOf(' · x')
  const freeIdx = raw.lastIndexOf(' · 免费')
  const cut = Math.max(idx, freeIdx)
  return cut > 0 ? raw.slice(0, cut) : raw === '' ? m.id : raw
}

/** 表格表头 / 数值单元格的共用样式。 */
const TABLE_HEAD: React.CSSProperties = {
  fontSize: 11,
  color: C.labelTertiary,
  fontWeight: 500,
  paddingBottom: 4,
  borderBottom: `1px solid ${C.borderL2}`,
}
const TABLE_HEAD_RIGHT: React.CSSProperties = { ...TABLE_HEAD, textAlign: 'right' }
const CELL_NUM: React.CSSProperties = { textAlign: 'right', fontSize: 11 }

async function requireOk(res: Response, fallback: string): Promise<void> {
  const body = await res.json().catch(() => undefined) as { ok?: boolean; error?: string } | undefined
  if (!res.ok || body?.ok !== true) throw new Error(body?.error ?? `${fallback}（HTTP ${res.status}）`)
}

export function TeleAgentCard(): React.JSX.Element {
  const [status, setStatus] = useState<StatusResponse | null>(null)
  const [wallet, setWallet] = useState<WalletResponse | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null)
  const [pasted, setPasted] = useState('')
  const [showLogin, setShowLogin] = useState(false)

  const refreshStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/teleagent/status')
      if (!res.ok) throw new Error(`无法读取 TeleAgent 状态（HTTP ${res.status}）`)
      setStatus((await res.json()) as StatusResponse)
    } catch (error) {
      setMessage({ type: 'err', text: error instanceof Error ? error.message : String(error) })
    }
  }, [])

  const refreshWallet = useCallback(async () => {
    try {
      const res = await fetch('/api/teleagent/wallet')
      setWallet((await res.json()) as WalletResponse)
    } catch (error) {
      setWallet({ ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }, [])

  useEffect(() => {
    void refreshStatus()
  }, [refreshStatus])

  useEffect(() => {
    if (status?.signedIn === true) void refreshWallet()
  }, [status?.signedIn, refreshWallet])

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])

  const submitToken = useCallback(async () => {
    if (pasted.trim() === '') {
      setMessage({ type: 'err', text: '请先粘贴 X-Token。' })
      return
    }
    setBusy(true)
    setMessage(null)
    try {
      const res = await fetch('/api/teleagent/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: pasted.trim() }),
      })
      let json: { ok?: boolean; account?: string; error?: string }
      try {
        json = (await res.json()) as typeof json
      } catch {
        throw new Error(`登录接口返回无效响应（HTTP ${res.status}）`)
      }
      if (json.ok === true) {
        setMessage({ type: 'ok', text: `登录成功：${json.account ?? ''}` })
        setPasted('')
        setShowLogin(false)
        await refreshStatus()
      } else {
        setMessage({ type: 'err', text: json.error ?? '登录失败' })
      }
    } catch (error) {
      setMessage({ type: 'err', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy(false)
    }
  }, [pasted, refreshStatus])

  const logout = useCallback(async () => {
    setBusy(true)
    setMessage(null)
    try {
      const res = await fetch('/api/teleagent/logout', { method: 'POST' })
      await requireOk(res, '退出登录失败')
      setWallet(null)
      setMessage({ type: 'ok', text: '已退出登录。' })
      await refreshStatus()
    } catch (error) {
      setMessage({ type: 'err', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy(false)
    }
  }, [refreshStatus])

  const claim = useCallback(async () => {
    setBusy(true)
    setMessage(null)
    try {
      const res = await fetch('/api/teleagent/claim', { method: 'POST' })
      const json = (await res.json()) as { ok?: boolean; claimed?: boolean; status?: CheckinStatus; error?: string }
      if (json.ok === true) {
        setMessage({ type: 'ok', text: json.claimed === true ? '已领取今日签到积分。' : '上游未确认领取状态，可刷新查看。' })
        await refreshWallet()
      } else {
        setMessage({ type: 'err', text: json.error ?? '领取失败' })
      }
    } catch (error) {
      setMessage({ type: 'err', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy(false)
    }
  }, [refreshWallet])

  const toggleModel = useCallback(
    async (id: string, disabled: boolean) => {
      setBusy(true)
      setMessage(null)
      try {
        if (status === null) return
        const next = status.models
          .filter((model) => model.id === id ? disabled : model.disabled)
          .map((model) => model.id)
        const res = await fetch('/api/teleagent/status/options', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ disabledModels: next }),
        })
        await requireOk(res, '模型开关保存失败')
        await refreshStatus()
      } catch (error) {
        setMessage({ type: 'err', text: error instanceof Error ? error.message : String(error) })
      } finally {
        setBusy(false)
      }
    },
    [status, refreshStatus],
  )

  /**
   * 手动拉起指纹代理。
   *
   * 代理是懒加载的：不点这个按钮，首次调用 TeleAgent 模型时也会自动拉起。
   * 走完 POST 之后再刷新状态，卡片就从「未启动」变成「运行中」。
   */
  const startProxy = useCallback(async () => {
    setBusy(true)
    setMessage(null)
    try {
      const res = await fetch('/api/teleagent/proxy/start', { method: 'POST' })
      await requireOk(res, '拉起指纹代理失败')
      setMessage({ type: 'ok', text: '指纹代理已拉起。' })
      await refreshStatus()
    } catch (error) {
      setMessage({ type: 'err', text: error instanceof Error ? error.message : String(error) })
      // 失败也要刷新：状态可能已变成「启动失败」，让用户看到真实原因
      await refreshStatus()
    } finally {
      setBusy(false)
    }
  }, [refreshStatus])

  const signedIn = status?.signedIn === true
  const models = status?.models ?? []
  // `!= null` 同时挡 undefined 和 null：老服务端不返回这个键，新服务端理论上
  // 不会返回 null，但少一个判据就够让整个卡片渲染时抛 TypeError。
  const proxy = status?.proxy ?? undefined
  const left = status?.expiresAt === undefined ? 0 : status.expiresAt - now
  const balanceInfo = wallet?.balance
  const balance = balanceInfo?.balance
  const checkin = wallet?.checkin

  return (
    <div style={CARD}>
      {/* ── 标题 ── */}
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
        <div style={{ fontSize: 15, fontWeight: 600, color: C.labelPrimary }}>TeleAgent</div>
        <div style={{ fontSize: 12, color: C.labelTertiary }}>
          天翼星辰 · OpenAI 兼容直连 · 无服务端提示词注入
        </div>
      </div>

      {/*
        指纹代理状态：代理没生效时请求照样成功，只是 TLS/H2 指纹不再伪装 ——
        不在卡片上明说，用户会一直以为自己没裸奔。所以这里必须显示。
        detail 自己已经说清了对象和结论（「指纹代理运行中（…）」），前缀不要再写
        「指纹代理：」，否则渲染成「指纹代理：指纹代理运行中（…）」。

        颜色三态：可用 = 成功色；懒加载待命/启动中 = 中性色（这是设计如此，不是
        故障，画成红色会让用户以为插件坏了）；真故障 = 错误色。
      */}
      {proxy !== undefined && (
        <div style={{ fontSize: 12, color: proxy.available ? C.success : proxy.lazy === true ? C.labelSecondary : C.error }}>
          <span>{proxy.available ? '✓ ' : proxy.lazy === true ? '· ' : '⚠ 未生效：'}{proxy.detail}</span>
          {!proxy.available && (
            <div style={{ color: C.labelSecondary, marginTop: 2 }}>
              {/*
                补救建议按原因区分：只有「没找到 exe」时放 exe 才是对的。
                外部代理不可达时放 exe 会改变行为（exe 优先级更高），是错误建议，
                所以服务端给了 hint 就用 hint。
              */}
              {proxy.hint ?? (
                <>
                  补救：把 <span style={MONO}>teleagent-tls-proxy.exe</span> 放到插件的{' '}
                  <span style={MONO}>tls-proxy/bin/</span> 目录后重启 DSH。
                </>
              )}
            </div>
          )}
          {/*
            手动拉起入口：只在服务端说「可以拉」时出现。点一下就走与首次请求
            相同的 `ensure()`，所以不用它也能自动拉起 —— 这个按钮是给「想现在就
            起好，而不是等第一次调用模型」的人用的。
          */}
          {proxy.starter === true && (
            <div style={{ marginTop: 6 }}>
              <button type="button" style={buttonStyle(false)} disabled={busy} onClick={() => void startProxy()}>
                立即拉起指纹代理
              </button>
            </div>
          )}
        </div>
      )}

      {message !== null && (
        <div
          style={{
            fontSize: 12,
            padding: '8px 10px',
            borderRadius: C.radiusSm,
            background: C.bgLayer2,
            color: message.type === 'ok' ? C.success : C.error,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          }}
        >
          {message.text}
        </div>
      )}

      {/* ── 登录态 ── */}
      <div>
        <div style={LABEL}>登录状态</div>
        {signedIn ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontSize: 13, color: C.labelPrimary }}>
              {status?.accountName !== undefined && status.accountName !== '' ? status.accountName : '已登录'}
              {status?.phone !== undefined && status.phone !== '' && (
                <span style={{ color: C.labelSecondary, marginLeft: 8, fontSize: 12 }}>{status.phone}</span>
              )}
              <span style={{ color: left <= 0 ? C.error : left < 3 * 86_400_000 ? C.warn : C.success, marginLeft: 10, fontSize: 12 }}>
                token 剩余 {humanLeft(left)}
              </span>
            </div>
            <div style={{ fontSize: 12, color: C.labelSecondary, ...MONO }}>
              token {status?.token} · device {status?.deviceId} · install {status?.installId}
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
              <button type="button" style={buttonStyle(false)} disabled={busy} onClick={() => void logout()}>
                退出登录
              </button>
              <button type="button" style={buttonStyle(false)} disabled={busy} onClick={() => void refreshStatus()}>
                刷新
              </button>
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <button type="button" style={buttonStyle(true)} disabled={busy} onClick={() => setShowLogin((v) => !v)}>
                {showLogin ? '收起登录' : '粘贴 token 登录'}
              </button>
            </div>
            {showLogin && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontSize: 12, color: C.labelSecondary }}>
                  粘贴 Cookie、PowerShell 脚本、cURL 或裸 token，插件会自动提取登录凭据：
                  <br />
                  ① 浏览器登录 <span style={{ ...MONO }}>agent.teleai.com.cn</span> 后，在 Network 里复制 Cookie；也可复制请求的 cURL / PowerShell，<b>整条粘贴</b>
                  <br />
                  ② 或只复制含 <span style={{ ...MONO }}>x-token=</span> / <span style={{ ...MONO }}>operationToken=</span> 的 Cookie
                  <br />
                  ③ 或裸 X-Token（<span style={{ ...MONO }}>Em9xR4:eyJ…</span>）
                </div>
                <textarea
                  value={pasted}
                  onChange={(e) => setPasted(e.target.value)}
                  placeholder="粘贴 Cookie / PowerShell / cURL / 裸 X-Token 均可"
                  rows={4}
                  style={{ ...INPUT, resize: 'vertical' }}
                  disabled={busy}
                />
                <button type="button" style={buttonStyle(true)} disabled={busy} onClick={() => void submitToken()}>
                  提交
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* ── 积分 ── */}
      {signedIn && (
        <div>
          <div style={LABEL}>积分</div>
          {wallet?.ok !== true ? (
            <div style={{ fontSize: 12, color: C.error }}>{wallet?.error ?? '读取中…'}</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ fontSize: 13, color: C.labelPrimary }}>
                {balance === undefined ? '—' : fmt(balance)} 积分可用
                {balanceInfo?.plan !== undefined && (
                  <span style={{ color: C.labelSecondary, marginLeft: 8, fontSize: 12 }}>{balanceInfo.plan}</span>
                )}
              </div>
              {balanceInfo?.activities.map((a) => (
                <div key={a.name} style={{ fontSize: 12, color: C.labelSecondary }}>
                  {a.name}：{a.remaining === undefined ? '—' : fmt(a.remaining)}
                  {a.total !== undefined ? ` / ${fmt(a.total)}` : ''}
                  {a.expireDays !== undefined ? ` · ${a.expireDays} 天后过期` : ''}
                </div>
              ))}
              {wallet?.usage?.pointsUsed !== undefined && (
                <div style={{ fontSize: 12, color: C.labelSecondary }}>
                  今日消耗：{fmt(wallet.usage.pointsUsed)} 积分
                  {wallet.usage.taskCount !== undefined ? ` · ${fmt(wallet.usage.taskCount)} 任务` : ''}
                  {wallet.usage.callCount !== undefined ? ` · ${fmt(wallet.usage.callCount)} 对话` : ''}
                  {wallet.usage.pointsAdded !== undefined && wallet.usage.pointsAdded > 0
                    ? ` · 新增 ${fmt(wallet.usage.pointsAdded)}`
                    : ''}
                </div>
              )}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 2 }}>
                <button
                  type="button"
                  style={buttonStyle(checkin?.claimed === false)}
                  disabled={busy || checkin?.claimed === true}
                  onClick={() => void claim()}
                >
                  {checkin?.claimed === true
                    ? (checkin.buttonText !== undefined && checkin.buttonText !== '' ? checkin.buttonText : '今日已领')
                    : checkin?.claimed === false
                      ? '领取每日签到积分'
                      : '查询签到状态'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── 模型清单（分列表格）── */}
      <div>
        <div style={LABEL}>
          模型（可用 {models.filter((m) => !m.disabled).length} / {models.length}）
        </div>
        {/*
          列宽用 fr 而不是固定 px：卡片可能出现在窄侧栏里，固定宽度会横向溢出。
          数值列右对齐，图片/积分列用等宽字体防止小数点抖动。
        */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'minmax(0, 1.5fr) minmax(0, 0.8fr) 0.9fr 0.9fr 0.6fr 0.7fr',
            columnGap: 8,
            alignItems: 'center',
            fontSize: 12,
          }}
        >
          {/* 表头 */}
          <div style={{ ...TABLE_HEAD }}>模型</div>
          <div style={{ ...TABLE_HEAD }}>名称</div>
          <div style={{ ...TABLE_HEAD_RIGHT }}>上下文</div>
          <div style={{ ...TABLE_HEAD_RIGHT }}>输出</div>
          <div style={{ ...TABLE_HEAD, textAlign: 'center' }}>图片</div>
          <div style={{ ...TABLE_HEAD_RIGHT }}>积分</div>
          {models.map((m) => (
            <label
              key={m.id}
              style={{
                display: 'contents',
                cursor: busy ? 'default' : 'pointer',
              }}
            >
              {/* checkbox 与模型 id 同占「模型」列：display:contents 下每个子元素
                  才是一个格子，7 个直接子元素会相对 6 列表头错位一列 */}
              <span
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  minWidth: 0,
                }}
              >
                <input
                  type="checkbox"
                  checked={!m.disabled}
                  disabled={busy}
                  onChange={(e) => void toggleModel(m.id, !e.target.checked)}
                />
                <span
                  style={{
                    ...MONO,
                    color: m.disabled ? C.labelTertiary : C.labelPrimary,
                    textDecoration: m.disabled ? 'line-through' : 'none',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={m.id}
                >
                  {m.id}
                </span>
              </span>
              <span style={{ color: m.disabled ? C.labelTertiary : C.labelPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {displayNameOf(m)}
              </span>
              <span style={{ ...CELL_NUM, color: m.disabled ? C.labelTertiary : C.labelPrimary }}>
                {formatWindow(m.contextWindow)}
              </span>
              <span style={{ ...CELL_NUM, color: C.labelSecondary }}>
                {formatWindow(m.maxTokens)}
              </span>
              <span style={{ textAlign: 'center', color: m.supportsImages ? C.labelPrimary : C.labelTertiary, fontSize: 11 }}>
                {m.supportsImages ? '✓' : '—'}
              </span>
              <span style={{ ...CELL_NUM, ...MONO, color: C.labelSecondary }}>
                {m.creditsRate > 0 ? `x${m.creditsRate}` : '免费'}
              </span>
            </label>
          ))}
        </div>
        <div style={{ fontSize: 11, color: C.labelTertiary, marginTop: 6 }}>
          取消勾选即从模型选择器移除；上下文为输入+输出总量（官方 API 不公布，1M 来自云电脑设置页）；
          全部模型都可发图 —— 极速档原生读图，其余档位由官方视觉模型 vision-standard 转成文字描述后转交（同一张图只识别一次）；
          积分按 tokens × 倍率计费，每天记得领签到积分。
        </div>
      </div>
    </div>
  )
}
