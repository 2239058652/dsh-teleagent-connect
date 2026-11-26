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

interface StatusResponse {
  signedIn: boolean
  accountId?: string
  accountName?: string
  phone?: string
  token?: string
  deviceId?: string
  installId?: string
  expiresAt?: number
  models: ModelInfo[]
}

interface CreditBucket {
  type: string
  total: number
  remaining: number
}

interface CheckinStatus {
  claimed?: boolean
  dailyClaimablePoints?: number
  totalClaimDays?: number
  totalClaimedPoints?: number
  buttonText?: string
}

interface WalletResponse {
  ok?: boolean
  credits?: CreditBucket[]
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

function buttonStyle(primary: boolean): React.CSSProperties {
  return {
    padding: '7px 14px',
    fontSize: 13,
    borderRadius: C.radiusSm,
    cursor: 'pointer',
    border: `1px solid ${primary ? C.brand : C.borderL2}`,
    background: primary ? C.brand : C.bgLayer1,
    color: primary ? '#ffffff' : C.labelPrimary,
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

const BUCKET_LABEL: Record<string, string> = {
  daily: '每日额度',
  bonus: '赠送积分',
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
      const json = (await res.json()) as { ok?: boolean; account?: string; error?: string }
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
    try {
      await fetch('/api/teleagent/logout', { method: 'POST' })
      setWallet(null)
      setMessage({ type: 'ok', text: '已退出登录。' })
      await refreshStatus()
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
      try {
        if (status === null) return
        const next = status.models
          .map((m) => (m.id === id ? disabled : m.disabled))
          .reduce<string[]>((acc, d, i) => {
            if (d) acc.push(status.models[i].id)
            return acc
          }, [])
        await fetch('/api/teleagent/status/options', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ disabledModels: next }),
        })
        await refreshStatus()
      } finally {
        setBusy(false)
      }
    },
    [status, refreshStatus],
  )

  const signedIn = status?.signedIn === true
  const models = status?.models ?? []
  const left = status?.expiresAt === undefined ? 0 : status.expiresAt - now
  const credits = wallet?.credits ?? []
  const totalRemaining = credits.reduce((acc, b) => acc + b.remaining, 0)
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
                  1) 浏览器打开 <span style={{ ...MONO }}>agent.teleai.com.cn</span> 并登录
                  <br />
                  2) DevTools → Network → 任一 <span style={{ ...MONO }}>/superCowork/sapi/</span> 请求
                  <br />
                  3) 复制请求头 <span style={{ ...MONO }}>X-Token</span> 的完整值（含 <span style={{ ...MONO }}>&lt;tenant&gt;:</span> 前缀）粘贴到下面
                </div>
                <textarea
                  value={pasted}
                  onChange={(e) => setPasted(e.target.value)}
                  placeholder="Emxxxxxx:eyJhbGciOiJIUzI1NiIs…"
                  rows={3}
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
                共 {fmt(totalRemaining)} 积分可用
              </div>
              {credits.map((bucket) => (
                <div key={bucket.type} style={{ fontSize: 12, color: C.labelSecondary }}>
                  {BUCKET_LABEL[bucket.type] ?? bucket.type}：{fmt(bucket.remaining)} / {fmt(bucket.total)}
                </div>
              ))}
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
                      ? `领取签到 ${checkin.dailyClaimablePoints !== undefined ? fmt(checkin.dailyClaimablePoints) : ''} 积分`
                      : '查询签到'}
                </button>
                {checkin?.totalClaimDays !== undefined && (
                  <span style={{ fontSize: 12, color: C.labelTertiary }}>
                    已领 {fmt(checkin.totalClaimDays)} 天
                    {checkin.totalClaimedPoints !== undefined ? ` / ${fmt(checkin.totalClaimedPoints)} 分` : ''}
                  </span>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── 模型清单 ── */}
      <div>
        <div style={LABEL}>
          模型（可用 {models.filter((m) => !m.disabled).length} / {models.length}）
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          {models.map((m) => (
            <label
              key={m.id}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                fontSize: 12,
                padding: '4px 0',
                color: m.disabled ? C.labelTertiary : C.labelPrimary,
                cursor: busy ? 'default' : 'pointer',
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
                  flex: 1,
                  textDecoration: m.disabled ? 'line-through' : 'none',
                }}
              >
                {m.id}
                {m.name !== undefined && m.name !== '' && m.name !== m.id && (
                  <span style={{ color: C.labelSecondary, marginLeft: 6 }}>({m.name})</span>
                )}
              </span>
              <span style={{ color: C.labelTertiary, fontSize: 11 }}>
                {m.supportsImages ? '图片 ' : ''}
                {m.creditsRate > 0 ? `积分 x${m.creditsRate}` : ''}
              </span>
            </label>
          ))}
        </div>
        <div style={{ fontSize: 11, color: C.labelTertiary, marginTop: 6 }}>
          取消勾选即从模型选择器移除；积分按 tokens × 倍率计费，每天记得领签到积分。
        </div>
      </div>
    </div>
  )
}
