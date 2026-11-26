/**
 * TeleAgent（天翼 AI 星辰超级智能体）产品常量与模型表。
 *
 * 签名/网关常量的出处与正确性验证：
 *   - 签名协议来自 alvinhuang0509-design/dsh-connect-teleagent 的 lib/sign.js（MIT），
 *     该实现已在 2026-11-04 用真实账号单次请求验证 HTTP 200；
 *   - 本插件在 2026-11-26 用网页版 X-Token + 自造 installId 复现了同一条链路
 *     （POST /api/v1/chat/completions → 200 text/event-stream）。
 *
 * @module dsh-teleagent-connect/constants
 */

/** 渠道级 apiKey，官方客户端内置常量（不是用户凭据）。 */
export const CHANNEL_API_KEY = 'sk-qvp4m6h9g20uM6PgYP7E'

/** 云网关验过的客户端版本（签名消息里的 appVersion 必须与 X-App-Version 头一致）。 */
export const APP_VERSION = '2.5.0'

/** 签名版本头（X-Superagent-Sign-Version）的值，网关只认 `v1`。 */
export const SIGN_VERSION = 'v1'

/** 签名消息内的方案常量 —— 注意它不是头里的版本值，两个字符串不同。 */
export const SIGN_SCHEME = 'superagent-auth-v1'

export const API_BASE = 'https://agent.teleai.com.cn/superCowork/sapi'

/** 推理端点路径。 */
export const INFER_PATH = '/api/v1/chat/completions'

/** 签名消息里出现的路径（含 /superCowork/sapi 前缀，与实际请求路径不同——网关只认这个）。 */
export const SIGN_PATH = '/superCowork/sapi' + INFER_PATH

/** 业务端点（只带 X-Token，不签名）。 */
export const USER_INFO_PATH = '/cowork/user_info'
export const USER_CENTER_PATH = '/user/portal/companyStore/userCenter'
export const DAY_TASK_PATH = '/user/portal/companyStore/v3/checkDayTask'
export const CHECK_TASK_PATH = '/user/portal/companyStore/checkTask'
export const DAILY_LOGIN_TYPE = 'daily_login'

export const ROUTE_TARGET = 'ops-gateway'
export const USER_AGENT = 'super-agent/1.0'

/** 一个可选模型。 */
export interface TeleAgentModel {
  /** 上游接受的模型 id（请求体里的 `model`） */
  id: string
  /** 显示名（官方中文名） */
  name: string
  contextWindow: number
  maxTokens: number
  supportsImages: boolean
  /** 积分倍率（上游按 tokens × 倍率计费），用于卡片展示 */
  creditsRate: number
}

/**
 * 静态模型表。
 *
 * 来源：网页版 `GET /api/v1/model-options`（2026-11-26，`context_limit: null`
 * 官方不公布窗口）+ anbulang/dsh-connect-teleagent 的模型表。
 *
 * ⚠ 上下文窗口的数字**不是官方 API 公布的**（`context_limit: null`），可信度分三档：
 *   - `chat-nano` **262144（256K）**：2026-11-26 实测确认 —— 发 262145 token
 *     被 400 拒绝，报错原文「maximum context length is 262144 tokens」
 *     （被拒请求不计费）。报错公式为 input + requested_output ≤ max，
 *     所以 256K 是**输入+输出总量**。
 *   - `chat-lite` 262144：同档推断（轻量不可能比轻速还小），未实测。
 *   - `chat-pro` / `chat-flagship` / `chat-flash` **1M**：云电脑客户端的
 *     「模型设置」页对「预置模型 3 模型」显示「上下文长度 1M」（官方 UI，
 *     2026-11-26）。⚠ 该值是个下拉框——若上下文长度按请求可选，API 裸请求
 *     的默认档位可能低于 1M；若日后出现 >400K 的 400 报错，回来查这个参数。
 *
 * ⚠ `model` 字段直接用官方 id；实测 5 个 id 全部可用（每个都发过真实请求）。
 */
export const MODELS: readonly TeleAgentModel[] = [
  { id: 'chat-pro', name: '智能', contextWindow: 1_000_000, maxTokens: 65_536, supportsImages: true, creditsRate: 0.6 },
  { id: 'chat-flagship', name: '旗舰', contextWindow: 1_000_000, maxTokens: 65_536, supportsImages: false, creditsRate: 1.0 },
  { id: 'chat-flash', name: '极速', contextWindow: 1_000_000, maxTokens: 65_536, supportsImages: true, creditsRate: 0.2 },
  { id: 'chat-lite', name: '轻量', contextWindow: 262_144, maxTokens: 65_536, supportsImages: false, creditsRate: 0.5 },
  { id: 'chat-nano', name: '轻速', contextWindow: 262_144, maxTokens: 65_536, supportsImages: false, creditsRate: 0.1 },
]

/** 全部模型（展示顺序即此顺序）。 */
export function allModels(): readonly TeleAgentModel[] {
  return MODELS
}

/** 按模型 id 查模型。 */
export function modelById(id: string): TeleAgentModel | undefined {
  return MODELS.find((m) => m.id === id)
}
