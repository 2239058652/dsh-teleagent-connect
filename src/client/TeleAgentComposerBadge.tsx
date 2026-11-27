/**
 * 输入框右侧徽标：选中 `teleagent` 路由的模型时才出现，点开显示账号、积分余额与当前模型。
 *
 * 不轮询：只有弹窗打开时才各请求一次；关掉就丢弃读数，下次打开重新取。
 *
 * @module dsh-teleagent-connect/client/TeleAgentComposerBadge
 */

import type * as React from 'react'
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { CSS, ensureBadgeStyles } from './badge-styles.ts'
import { TELEAGENT_ICON_DATA_URI } from './teleagent-icon.ts'

/** 本插件注册的 provider 路由。 */
const PROVIDER_ROUTE = 'teleagent'

/** 只读模型选择目录里本徽标用到的两个方法，避免为一个字段引入整包依赖。 */
export interface ModelSelectionStore {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => { current: { provider: string; model?: string } | null } | undefined
}

export interface TeleAgentComposerBadgeProps {
  /** 输入框当前是否禁止交互。 */
  locked?: boolean
  /** 当前会话 id。 */
  sessionId?: string
  directoryFor?: (sessionId: string) => ModelSelectionStore | undefined
}

/** 徽标只用到 `/status` 里这几个字段。 */
interface StatusView {
  signedIn: boolean
  accountName?: string
  expiresAt?: number
  models: {
    id: string
    name?: string
    contextWindow: number
    maxTokens: number
    supportsImages: boolean
    creditsRate: number
    disabled: boolean
  }[]
}

interface WalletView {
  balance?: { balance?: number; plan?: string }
  usage?: { taskCount?: number; callCount?: number; pointsUsed?: number; pointsAdded?: number }
  checkin?: { claimed?: boolean; buttonText?: string }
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
  if (!Number.isFinite(n)) return '-'
  const whole = String(Math.trunc(Math.abs(n)))
  return `${n < 0 ? '-' : ''}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`
}

function formatWindow(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '-'
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000
    return `${millions >= 10 ? Math.round(millions) : Number(millions.toFixed(1))}M`
  }
  // 与卡片保持一致：整千且 <100K 缩写为 K，其余精确显示（65,536 不是 65.5K）
  if (tokens % 1000 === 0 && tokens < 100_000) return `${tokens / 1000}K`
  return tokens >= 1000 ? fmt(tokens) : String(tokens)
}

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    headers: { accept: 'application/json' },
    credentials: 'same-origin',
    cache: 'no-store',
    ...(signal === undefined ? {} : { signal }),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return (await response.json()) as T
}

/** 请求是否已被取消（独立函数：内联写法会让 tsc 把 aborted 收窄成 false）。 */
function abortedOf(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

export function TeleAgentComposerBadge({
  locked,
  directoryFor,
  sessionId,
}: TeleAgentComposerBadgeProps): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<StatusView | undefined>(undefined)
  const [wallet, setWallet] = useState<WalletView | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [now, setNow] = useState(() => Date.now())
  const root = useRef<HTMLDivElement | null>(null)
  const panelId = useId()

  useEffect(() => {
    ensureBadgeStyles()
  }, [])

  const directory = sessionId === undefined ? undefined : directoryFor?.(sessionId)
  const current = useSyncExternalStore(
    useCallback((listener: () => void) => directory?.subscribe(listener) ?? (() => undefined), [directory]),
    useCallback(() => directory?.getSnapshot()?.current ?? null, [directory]),
  )
  const mine = current?.provider === PROVIDER_ROUTE

  // 切走模型时关掉弹窗，避免它描述一个已经不在使用的模型。
  useEffect(() => {
    if (!mine) setOpen(false)
  }, [mine])

  const load = useCallback(async (signal?: AbortSignal): Promise<void> => {
    setBusy(true)
    setError(undefined)
    try {
      const value = await getJson<StatusView>('/api/teleagent/status', signal)
      if (abortedOf(signal)) return
      setStatus(value)
      setNow(Date.now())
      if (value.signedIn) {
        const walletJson = await getJson<{ ok?: boolean; balance?: WalletView['balance']; usage?: WalletView['usage']; checkin?: WalletView['checkin']; error?: string }>(
          '/api/teleagent/wallet',
          signal,
        ).catch(() => undefined)
        if (abortedOf(signal)) return
        setWallet(walletJson?.ok === true ? { balance: walletJson.balance, usage: walletJson.usage, checkin: walletJson.checkin } : undefined)
      } else {
        setWallet(undefined)
      }
    } catch (failure: unknown) {
      if (abortedOf(signal)) return
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      if (!abortedOf(signal)) setBusy(false)
    }
  }, [])

  // 打开弹窗时拉一次
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    void load(controller.signal)
    return () => {
      controller.abort()
    }
  }, [open, load])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      if (root.current !== null && !root.current.contains(event.target as Node)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  if (!mine) return null

  const modelId = current?.model
  const model = status?.models.find((item) => item.id === modelId)
  const signedIn = status?.signedIn === true
  const left = status?.expiresAt === undefined ? 0 : status.expiresAt - now
  const balance = wallet?.balance?.balance

  return (
    <div className={CSS.root} ref={root}>
      <button
        type="button"
        className={open ? `${CSS.button} ${CSS.buttonOpen}` : CSS.button}
        aria-label="TeleAgent 状态"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title="TeleAgent · 账号与积分"
        disabled={locked === true}
        onClick={() => setOpen((value) => !value)}
      >
        <img className={CSS.icon} src={TELEAGENT_ICON_DATA_URI} alt="" aria-hidden="true" />
      </button>

      {open
        ? (
          <div className={CSS.panel} id={panelId} role="dialog" aria-label="TeleAgent 状态">
            <div className={CSS.head}>
              <span className={CSS.title}>天翼星辰 TeleAgent</span>
              <button
                type="button"
                className={CSS.close}
                aria-label="刷新"
                title="刷新"
                disabled={busy}
                onClick={() => void load()}
              >
                {busy ? '…' : '↻'}
              </button>
            </div>

            {error !== undefined ? <p className={CSS.error}>{error}</p> : null}

            {status === undefined
              ? <p className={CSS.loading}>读取中…</p>
              : (
                <>
                  <div className={CSS.row}>
                    <span className={CSS.rowLabel}>账号</span>
                    <span className={CSS.rowValue}>
                      {signedIn
                        ? status.accountName !== undefined && status.accountName !== ''
                          ? status.accountName
                          : '已登录'
                        : '未登录'}
                    </span>
                  </div>

                  {signedIn
                    ? (
                      <div className={CSS.row}>
                        <span className={CSS.rowLabel}>token</span>
                        <span className={CSS.rowValue}>剩余 {humanLeft(left)}</span>
                      </div>
                    )
                    : null}

                  <div className={CSS.row}>
                    <span className={CSS.rowLabel}>积分</span>
                    <span className={CSS.rowValue}>
                      {balance === undefined ? '-' : fmt(balance)}
                      {wallet?.checkin?.claimed === false ? ' · 签到可领' : ''}
                    </span>
                  </div>

                  {wallet?.usage?.pointsUsed !== undefined
                    ? (
                      <div className={CSS.row}>
                        <span className={CSS.rowLabel}>今日消耗</span>
                        <span className={CSS.rowValue}>
                          {fmt(wallet.usage.pointsUsed)} 积分
                          {wallet.usage.taskCount !== undefined ? ` · ${fmt(wallet.usage.taskCount)} 任务` : ''}
                          {wallet.usage.pointsAdded !== undefined && wallet.usage.pointsAdded > 0
                            ? ` · 领 ${fmt(wallet.usage.pointsAdded)}`
                            : ''}
                        </span>
                      </div>
                    )
                    : null}

                  <div className={CSS.modelBox}>
                    <div className={CSS.modelName}>{modelId ?? '未知模型'}</div>
                    {model === undefined
                      ? null
                      : (
                        <div className={CSS.modelMeta}>
                          上下文 {formatWindow(model.contextWindow)} · 输出 {formatWindow(model.maxTokens)}
                          {model.supportsImages ? ' · 图片' : ''}
                          {model.creditsRate > 0 ? ` · 积分 x${model.creditsRate}` : ''}
                        </div>
                      )}
                  </div>

                  {signedIn ? null : <p className={CSS.hint}>未登录：到设置 → 插件 → TeleAgent 粘贴 token。</p>}
                </>
              )}

            <p className={CSS.foot}>直连天翼星辰网关 · 积分按 tokens × 倍率计费 · 每日可领签到积分</p>
          </div>
        )
        : null}
    </div>
  )
}
