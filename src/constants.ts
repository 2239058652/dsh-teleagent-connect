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
/**
 * 今日用量统计。
 *
 * ⚠ 旧接口 `/superCowork/sapi/user/portal/usage/stats/overview` 已废弃
 *   （2026-11-27 实测恒返 0，而官方门户有真实消耗）；新版门户走独立的
 *   meter 网关（不带 /superCowork/sapi 前缀）：
 *   `/meter/super-agent/user/portal/usage/summary?startDate=&endDate=`
 *   → `{todayTaskCount, todayCallCount, todayPointsUsed, todayPointsAdded}`
 *   （正是官方「用量统计」页四个卡片的数据源）。
 */
export const USAGE_SUMMARY_BASE = 'https://agent.teleai.com.cn/meter/super-agent/user/portal/usage/summary'
export const DAY_TASK_PATH = '/user/portal/companyStore/v3/checkDayTask'
export const CHECK_TASK_PATH = '/user/portal/companyStore/checkTask'
export const DAILY_LOGIN_TYPE = 'daily_login'

export const ROUTE_TARGET = 'ops-gateway'
export const USER_AGENT = 'super-agent/1.0'

/** 上游请求超时。 */
export const REQUEST_TIMEOUT_MS = 120_000

/**
 * 视觉桥模型 —— 官方客户端内置 `image_understanding` 工具用的专用视觉模型。
 *
 * 出处：第三方 teleagent-proxy（liao96312）dump 官方内核进程内存取得的真实请求：
 *   POST /superCowork/sapi/api/v1/chat/completions
 *   X-Teleai-Run-Unit-Type: tool_call
 *   {"model":"vision-standard", ...}
 * 原作者实测：**只**把 run-unit-type 改成 tool_call、模型仍用 chat-pro → 模型回
 * 「我看不到图片」；必须同时换成 vision-standard 才生效。所以视觉桥调用必须
 * 「vision-standard + tool_call」成对出现（见 shim.ts describeImage）。
 *
 * 它是官方内部工具模型、不出现在 `model-options` 目录里，因此**不进 MODELS 表**，
 * 也不该出现在用户选择器里。
 *
 * ⚠ 旧做法（2026-11-27 起）是让 chat-flash 这个聊天档兼职看图转文字——那是网关
 *   当时只放行 chat-flash 收图的权宜之计，与官方用法完全不同，现已废弃。
 */
export const VISION_BRIDGE_MODEL = 'vision-standard'

/**
 * 原生能吃图片、不该走视觉桥的档位。
 *
 * `chat-flash` 是网关唯一原生放行 `image_url` 内容块的聊天档（实测可用；`chat-pro`
 * 会随机路由到纯文本后端、`chat-flagship` 直接 400/1210）。对它做视觉桥是**倒退**：
 * 多花一次上游调用，还把原图降级成一段文字转述。所以桥只服务「不能看图的档位」。
 *
 * ⚠ 这份名单只描述**网关入口**的放行情况，与「模型底层有没有视觉」无关。
 */
export const NATIVE_IMAGE_MODELS: readonly string[] = ['chat-flash']

/**
 * 官方视觉模型的最小边限制：任一边 < 14px 的图上游直接回
 * `Image dimensions are too small`。小于它就不要发（省一次无谓 400）。
 */
export const VISION_MIN_IMAGE_EDGE = 14

/** 视觉桥的看图提示词：要求逐字转写，下游模型只能靠这段文字「看」图。 */
export const VISION_BRIDGE_PROMPT =
  '请客观、详尽地描述这张图片，供无法看图的模型使用：' +
  '逐字转写所有可见文字与数字；说明图表/界面/文档的结构、颜色与布局；' +
  '如有代码或表格，完整转写。不要评价，不要省略。'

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
 * 只列官方在售的 3 个预置档 + 尝鲜档（网页选择器 / 云电脑设置页，2026-11-26/12-01，
 * 2026-12-04 新增 qwen4-max / kimi-k3.1-pro-a 两个第三方尝鲜档）。
 *
 * ⚠ 曾有 `chat-lite`（x0.5）/ `chat-nano`（x0.1，256K 上下文实测）两个隐藏档位：
 *   不在官方选择器里，但 2026-11-26 API 实测仍正常路由（200 出流）。因不在售
 *   随时可能下线，本插件不收录 —— 要用的话把下面注释里的两行解开即可。
 *
 * 上下文窗口：`model-options` 的 `context_limit: null`（官方 API 不公布）。
 *   - pro/flagship/flash **1M**：云电脑客户端「模型设置」页对「预置模型 3 模型」
 *     显示「上下文长度 1M」（官方 UI，2026-11-26）。⚠ 该值是个下拉框——若长度
 *     按请求可选，API 裸请求的默认档位可能低于 1M；若日后出现 >400K 的 400
 *     报错，回来查这个参数。窗口按**输入+输出总量**计。
 *
 * ⚠ `model` 字段直接用官方 id；3 个预置档实测可用（每个都发过真实请求），
 *   `xing4.1-preview` 仅有 model-options 元数据佐证（刚上线，未发过真实推理请求）——
 *   首次使用若 400/404，先确认官方没把这个尝鲜档下线。
 */
export const MODELS: readonly TeleAgentModel[] = [
  // ⚠ 图片声明为「转述」语义：**原生放行图片的档位除外**（当前只有 chat-flash，
  //   见 NATIVE_IMAGE_MODELS），其余档位的带图请求由 shim 先调官方专用视觉模型
  //   vision-standard 看图 → 文字描述替换（见 shim.ts bridgeVision）。
  //
  //   为什么不放行 chat-pro：官方 chat-* 档收图不可靠 —— 实测 chat-pro 1 次收图但
  //   模型看不见 + 2 次 400 1210（智能路由会随机落到纯文本后端）。失败代价不对称：
  //   错纳入 → 随机 400 打断会话；错排除 → 多一次视觉调用，但一定可用。
  //
  //   全部在售档位都声明 supportsImages: true，DSH 才会放行附图；实际视觉质量
  //   以转述为准（chat-flash 除外，它看的是原图）。
  { id: 'chat-pro', name: '智能 · x0.6', contextWindow: 1_000_000, maxTokens: 65_536, supportsImages: true, creditsRate: 0.6 },
  { id: 'chat-flagship', name: '旗舰 · x1.0', contextWindow: 1_000_000, maxTokens: 65_536, supportsImages: true, creditsRate: 1.0 },
  { id: 'chat-flash', name: '极速 · x0.2', contextWindow: 1_000_000, maxTokens: 65_536, supportsImages: true, creditsRate: 0.2 },
  // —— 尝鲜档（category: frontier，限时免费）——
  // 星辰自研开源模型本体（285B/17B MoE，昇腾 910C 训练，Apache 2.0，2026-11-23 上线）。
  // 官方首次给出上下文数值：input 896K + output 128K = 总量 1,024,000；points_multiplier
  // 为空（免费期，显示「免费」）。纯文本模型无视觉，发图走视觉桥转述。
  // ⚠ 尝鲜档随时可能下线，下线后请求 400，删除本行重新构建即可。
  { id: 'xing4.1-preview', name: 'Xing4.1-Preview · 免费', contextWindow: 1_024_000, maxTokens: 128_000, supportsImages: true, creditsRate: 0 },
  // qwen4-max / kimi-k3.1-pro-a：第三方尝鲜档（2026-12 上线）。官方 capabilities
  // 标 input.image: true——但该字段对 chat-* 全程不可信，网关入口是否放行未实测；
  // 保守起见走视觉桥（保证能发图），若要启用原生视觉需先实测 1210 是否放行。
  // context_limit 官方未给数值，按尝鲜档惯例声明 1M（未验证，超限 400 再调）。
  { id: 'qwen4-max', name: 'Qwen4-Max · x2.1', contextWindow: 1_000_000, maxTokens: 65_536, supportsImages: true, creditsRate: 2.1 },
  { id: 'kimi-k3.1-pro-a', name: 'Kimi K3.1 Pro · x4.3', contextWindow: 1_000_000, maxTokens: 65_536, supportsImages: true, creditsRate: 4.3 },
  // —— 隐藏档位（不在官方选择器，API 实测仍可用；随下线风险自负）——
  // { id: 'chat-lite', name: '轻量 · x0.5', contextWindow: 262_144, maxTokens: 65_536, supportsImages: false, creditsRate: 0.5 },
  // { id: 'chat-nano', name: '轻速', contextWindow: 262_144, maxTokens: 65_536, supportsImages: false, creditsRate: 0.1 },
]

/** 全部模型（展示顺序即此顺序）。 */
export function allModels(): readonly TeleAgentModel[] {
  return MODELS
}

/** 按模型 id 查模型。 */
export function modelById(id: string): TeleAgentModel | undefined {
  return MODELS.find((m) => m.id === id)
}
