/**
 * 业务接口：账号信息、积分余额、签到。
 *
 * 这些端点**只带 X-Token，不签名**（实测 GET 请求连签名头都没有）。
 *
 * @module dsh-teleagent-connect/upstream
 */

import {
  API_BASE,
  CHECK_TASK_PATH,
  CREDITS_BALANCE_PATH,
  DAY_TASK_PATH,
  DAILY_LOGIN_TYPE,
  USER_INFO_PATH,
} from './constants.ts'
import { buildBusinessHeaders } from './sign.ts'
import type { SignCredential } from './sign.ts'

/** 上游账号信息（`GET /cowork/user_info`）。 */
export interface TeleAgentUserInfo {
  accountId: string
  accountName: string
  /** 上游返回时已打码（`176****7973`） */
  phone?: string
}

/**
 * 验证 token 并取账号信息。
 *
 * 返回 undefined 表示 token 无效/已过期 —— 调用方据此决定是否接受粘贴的 token。
 */
export async function fetchUserInfo(
  credential: SignCredential,
  opts: { signal?: AbortSignal } = {},
): Promise<TeleAgentUserInfo | undefined> {
  let res: Response
  try {
    res = await fetch(API_BASE + USER_INFO_PATH, {
      headers: buildBusinessHeaders(credential),
      signal: opts.signal ?? AbortSignal.timeout(15_000),
    })
  } catch {
    return undefined
  }
  if (!res.ok) return undefined
  let json: { code?: unknown; data?: Record<string, unknown> }
  try {
    json = (await res.json()) as typeof json
  } catch {
    return undefined
  }
  const data = json.data
  const accountId = data?.accountId ?? data?.userId
  if (typeof accountId !== 'string' || accountId === '') return undefined
  return {
    accountId,
    accountName: String(data?.accountName ?? data?.userName ?? accountId),
    ...(typeof data?.phone === 'string' && data.phone !== '' ? { phone: data.phone } : {}),
  }
}

/** 一个积分桶（`GET /credits/balance` 的行）。 */
export interface CreditBucket {
  type: string
  total: number
  remaining: number
}

/**
 * 积分余额（分桶：daily / bonus）。
 *
 * wire 形状：`{"data":[{"credit_type":"daily","total_credits":100,"remaining_credits":97},…]}`
 */
export async function fetchCredits(
  credential: SignCredential,
  opts: { signal?: AbortSignal } = {},
): Promise<CreditBucket[] | undefined> {
  let res: Response
  try {
    res = await fetch(API_BASE + CREDITS_BALANCE_PATH, {
      headers: buildBusinessHeaders(credential),
      signal: opts.signal ?? AbortSignal.timeout(15_000),
    })
  } catch {
    return undefined
  }
  if (!res.ok) return undefined
  let json: { data?: unknown }
  try {
    json = (await res.json()) as typeof json
  } catch {
    return undefined
  }
  if (!Array.isArray(json.data)) return undefined
  const buckets: CreditBucket[] = []
  for (const row of json.data) {
    const item = row as Record<string, unknown>
    const type = typeof item.credit_type === 'string' ? item.credit_type : ''
    const total = Number(item.total_credits)
    const remaining = Number(item.remaining_credits)
    if (type === '' || !Number.isFinite(total) || !Number.isFinite(remaining)) continue
    buckets.push({ type, total, remaining })
  }
  return buckets
}

/** 签到面板状态（`GET /user/portal/companyStore/v3/checkDayTask`）。 */
export interface CheckinStatus {
  /** 今天是否已领 */
  claimed?: boolean
  /** 每日可领积分 */
  dailyClaimablePoints?: number
  /** 累计领取天数 */
  totalClaimDays?: number
  /** 累计已领积分 */
  totalClaimedPoints?: number
  /** 上游按钮文案（「今日已领」等） */
  buttonText?: string
}

function toNumber(value: unknown): number | undefined {
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

export async function fetchCheckinStatus(
  credential: SignCredential,
  opts: { signal?: AbortSignal } = {},
): Promise<CheckinStatus | undefined> {
  let res: Response
  try {
    res = await fetch(API_BASE + DAY_TASK_PATH, {
      headers: buildBusinessHeaders(credential),
      signal: opts.signal ?? AbortSignal.timeout(15_000),
    })
  } catch {
    return undefined
  }
  if (!res.ok) return undefined
  let json: { data?: Record<string, unknown> }
  try {
    json = (await res.json()) as typeof json
  } catch {
    return undefined
  }
  const task = (json.data?.daily_task ?? {}) as Record<string, unknown>
  const out: CheckinStatus = {}
  const claimed = task.claimed_today
  if (claimed === true || claimed === false || claimed === 1 || claimed === 0) out.claimed = Boolean(claimed)
  const claimable = toNumber(task.daily_claimable_points)
  if (claimable !== undefined) out.dailyClaimablePoints = claimable
  const days = toNumber(task.total_claim_days)
  if (days !== undefined) out.totalClaimDays = days
  const claimedPoints = toNumber(task.total_claimed_points)
  if (claimedPoints !== undefined) out.totalClaimedPoints = claimedPoints
  if (typeof task.button_text === 'string' && task.button_text !== '') out.buttonText = task.button_text
  return out
}

/**
 * 领取每日签到积分。
 *
 * ⚠ 上游这条是 **GET**（`GET checkTask?type=daily_login`），不是 POST。
 *   响应形状没有文档，领完后重查面板取权威的 `claimed_today` 状态。
 */
export async function claimDailyCheckin(
  credential: SignCredential,
): Promise<{ claimed: boolean; status?: CheckinStatus }> {
  const res = await fetch(`${API_BASE}${CHECK_TASK_PATH}?type=${DAILY_LOGIN_TYPE}`, {
    headers: buildBusinessHeaders(credential),
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`领取失败（HTTP ${res.status}）：${text.slice(0, 200)}`)
  }
  const status = await fetchCheckinStatus(credential)
  return { claimed: status?.claimed === true, ...(status === undefined ? {} : { status }) }
}
