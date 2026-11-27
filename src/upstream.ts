/**
 * 业务接口：账号信息、积分余额、签到。
 *
 * 这些端点**只带 X-Token，不签名**（实测 GET 请求连签名头都没有）。
 *
 * ⚠ 端点形状全部为 2026-11-26 网页版实测（v3 改版后与
 *   alvinhuang0509-design/dsh-connect-teleagent 文档里的 v2 形状不同）：
 *
 *   - 余额：`GET /user/portal/companyStore/userCenter`
 *     `data.current_points_balance`（字符串「10521.11」）+ `plan_display_name`
 *     + `activities[]`（name / remaining_activity_points / total_activity_points / expire_days）
 *   - 签到状态：`GET /user/portal/companyStore/v3/checkDayTask`
 *     `data.activity_data[]` 里 `action_type === "api"` 且 `jump_url` 含
 *     `checkTask?type=daily_login` 的条目：`action_text`（「今日已领」）、
 *     `action_status`（`completed` = 已领）
 *   - 领取动作：`GET /user/portal/companyStore/checkTask?type=daily_login`
 *     （是 **GET**；已领过返回 `{"code":200,"data":[]}`）
 *
 * @module dsh-teleagent-connect/upstream
 */

import {
  API_BASE,
  CHECK_TASK_PATH,
  DAY_TASK_PATH,
  DAILY_LOGIN_TYPE,
  USAGE_SUMMARY_BASE,
  USER_CENTER_PATH,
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

function toNumber(value: unknown): number | undefined {
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

/** 积分余额（`GET /user/portal/companyStore/userCenter`）。 */
export interface Balance {
  /** 当前可用积分（两位小数，由字符串转来） */
  balance: number | undefined
  /** 套餐名（「免费版」等） */
  plan?: string
  /** 活动积分桶（积分福利社等，带过期天数） */
  activities: { name: string; remaining: number | undefined; total: number | undefined; expireDays: number | undefined }[]
}

/**
 * 读积分余额。注意：不存在 `/user/portal/credits/balance`（那是 MuseWork 的
 * 形状，实测 404）—— 余额在 `userCenter` 的 `current_points_balance` 里。
 */
export async function fetchBalance(
  credential: SignCredential,
  opts: { signal?: AbortSignal } = {},
): Promise<Balance | undefined> {
  let res: Response
  try {
    res = await fetch(API_BASE + USER_CENTER_PATH, {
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
  const data = json.data
  if (data === undefined || typeof data !== 'object') return undefined
  const activities: Balance['activities'] = []
  if (Array.isArray(data.activities)) {
    for (const row of data.activities as Record<string, unknown>[]) {
      if (typeof row.name !== 'string') continue
      activities.push({
        name: row.name,
        remaining: toNumber(row.remaining_activity_points),
        total: toNumber(row.total_activity_points),
        expireDays: toNumber(row.expire_days),
      })
    }
  }
  return {
    balance: toNumber(data.current_points_balance),
    ...(typeof data.plan_display_name === 'string' && data.plan_display_name !== ''
      ? { plan: data.plan_display_name }
      : {}),
    activities,
  }
}

/** 签到面板状态（`GET /user/portal/companyStore/v3/checkDayTask`）。 */
export interface CheckinStatus {
  /** 今天是否已领（`action_status === "completed"`） */
  claimed?: boolean
  /** 上游按钮文案（「今日已领」/「领取」等） */
  buttonText?: string
}

/** 从 `activity_data[]` 里找每日签到条目（`action_type:"api"` + checkTask 的 jump_url）。 */
function findSigninEntry(data: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const list = data?.activity_data
  if (!Array.isArray(list)) return undefined
  return (list as Record<string, unknown>[]).find(
    (item) =>
      item.action_type === 'api' &&
      typeof item.jump_url === 'string' &&
      item.jump_url.includes('checkTask?type=daily_login'),
  )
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
  const entry = findSigninEntry(json.data)
  if (entry === undefined) return undefined
  const out: CheckinStatus = {}
  if (entry.action_status === 'completed') out.claimed = true
  else if (typeof entry.action_status === 'string') out.claimed = false
  if (typeof entry.action_text === 'string' && entry.action_text !== '') out.buttonText = entry.action_text
  return out
}

/**
 * 领取每日签到积分。
 *
 * ⚠ 上游这条是 **GET**（`GET checkTask?type=daily_login`），不是 POST。
 *   已领过时返回 `{"code":200,"data":[]}`（也是 200，无法从状态码区分）——
 *   所以领完后重查面板，以上游 `action_status` 为准。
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

/** 今日用量（新版 meter 网关 `usage/summary`，官方「用量统计」页的数据源）。 */
export interface TodayUsage {
  /** 今日任务数 */
  taskCount: number | undefined
  /** 今日对话数 */
  callCount: number | undefined
  /** 今日消耗积分 */
  pointsUsed: number | undefined
  /** 今日新增积分（签到/赠送） */
  pointsAdded: number | undefined
}

/** 今天在 Asia/Shanghai 时区的日期（上游统计按北京时间分日）。 */
function todayCn(): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date())
}

export async function fetchTodayUsage(
  credential: SignCredential,
  opts: { signal?: AbortSignal } = {},
): Promise<TodayUsage | undefined> {
  const day = todayCn()
  let res: Response
  try {
    res = await fetch(`${USAGE_SUMMARY_BASE}?startDate=${day}&endDate=${day}`, {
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
  const data = json.data
  if (data === undefined || typeof data !== 'object') return undefined
  return {
    taskCount: toNumber(data.todayTaskCount),
    callCount: toNumber(data.todayCallCount),
    pointsUsed: toNumber(data.todayPointsUsed),
    pointsAdded: toNumber(data.todayPointsAdded),
  }
}
