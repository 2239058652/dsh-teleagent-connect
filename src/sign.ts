/**
 * TeleAgent 云网关请求签名 —— 修正版 `v1` 协议（两轮嵌套 HMAC-SHA256，小写 hex）。
 *
 *   K        = X-Token（`<tenant>:<JWT>` 形状）去掉 tenant 后 JWT 的第 3 段
 *   m1       = ["superagent-auth-v1", token, installId, tsSec, nonce].join("/")
 *   sig1     = hex(HMAC_SHA256(K, m1))
 *   bodyHash = hex(SHA256(实际发送的请求体原始字节))
 *   m2       = ["superagent-auth-v1", METHOD, signPath, tsSec, nonce,
 *               appVersion, bodyHash].join("\n")
 *   sig2     = hex(HMAC_SHA256(sig1, m2))  => X-Superagent-Signature
 *
 * 实测过的坑（2026-11-26 本插件用网页版 X-Token 复现整条链路成功）：
 *   - 第一轮分隔符是 `/`，第二轮是 `\n` —— 两者不同，是最容易踩的坑；
 *   - 密钥是 JWT 签名段，不是 channel apiKey，也不是什么服务端下发的 session key；
 *   - 时间戳是 unix **秒**（10 位）；毫秒会回 40103 时间不同步；
 *   - body 哈希必须覆盖**实际发送**的字节：签名与 fetch 用同一个字符串，
 *     绝不能签完再重新序列化；
 *   - 头里的版本是 `v1`（X-Superagent-Sign-Version），消息里的方案常量是
 *     `superagent-auth-v1` —— 两个不同的字符串；
 *   - 编码是小写 hex（不是 base64url）；
 *   - nonce 是带连字符的 UUID，在 m1、m2 和头里复用同一个值；
 *   - `X-SA-*` 那组头完全不发：云网关不验它，发了只是噪声。
 *
 * 协议出处：alvinhuang0509-design/dsh-connect-teleagent（MIT），
 * 参考 liao96312/teleagent-proxy 的 docs/signature-algorithms.md。
 *
 * @module dsh-teleagent-connect/sign
 */

import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import {
  API_BASE,
  APP_VERSION,
  CHANNEL_API_KEY,
  INFER_PATH,
  ROUTE_TARGET,
  SIGN_PATH,
  SIGN_SCHEME,
  SIGN_VERSION,
  USER_AGENT,
} from './constants.ts'

/** 内核 tracking id 用的 base62 字母表。 */
const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

function base62(n: number): string {
  let s = ''
  for (let i = 0; i < n; i++) s += B62[randomBytes(1)[0] % 62]
  return s
}

/** 内核形状的 `<prefix>_<12hex><14base62>` tracking id（如 `ses_…`）。签名不校验它。 */
export function trackingId(prefix: string): string {
  const ms = Date.now()
  const inv = (~ms) >>> 0
  const hex = ((inv.toString(16)) + randomBytes(3).toString('hex')).slice(0, 12).padEnd(12, '0')
  return `${prefix}_${hex}${base62(14)}`
}

/** UUIDv7，对应内核的 X-Request-Id 形态。签名不校验它。 */
export function uuidv7(): string {
  const b = randomBytes(16)
  const ms = Date.now()
  b.writeBigUInt64BE(BigInt(ms), 0)
  b[6] = (b[6] & 0x0f) | 0x70
  b[8] = (b[8] & 0x3f) | 0x80
  const h = b.toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/** 从 `<tenant>:<JWT>` 形状的 X-Token 里提取 HMAC 密钥（JWT 第 3 段）。 */
export function signingKeyOf(token: string): string {
  const jwt = token.includes(':') ? token.split(':').slice(1).join(':') : token
  const parts = jwt.split('.')
  if (parts.length < 3 || parts[2] === '') {
    throw new Error('teleagent: X-Token 不是 <tenant>:<JWT> 形状，无法提取签名密钥')
  }
  return parts[2]
}

/** 计算 v1 `X-Superagent-Signature`（64 位小写 hex）。 */
export function computeSignature(args: {
  token: string
  installId: string
  tsSec: number
  nonce: string
  /** 实际发送的请求体原始字节 */
  body: string | Buffer
  method?: string
  signPath?: string
  appVersion?: string
}): string {
  const { token, installId, tsSec, nonce, body } = args
  const method = (args.method ?? 'POST').toUpperCase()
  const signPath = args.signPath ?? SIGN_PATH
  const appVersion = args.appVersion ?? APP_VERSION
  const K = signingKeyOf(token)

  // 第一轮：`/` 分隔，密钥是 JWT 签名段
  const m1 = [SIGN_SCHEME, token, installId, String(tsSec), nonce].join('/')
  const sig1 = createHmac('sha256', K).update(m1, 'utf8').digest('hex')

  // 第二轮：`\n` 分隔，密钥是第一轮的 hex **字符串**
  const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')
  const bodyHash = createHash('sha256').update(bodyBuf).digest('hex')
  const m2 = [SIGN_SCHEME, method, signPath, String(tsSec), nonce, appVersion, bodyHash].join('\n')
  return createHmac('sha256', sig1).update(m2, 'utf8').digest('hex')
}

/** 登录凭据（与 auth.ts 的存储形状一致）。 */
export interface SignCredential {
  token: string
  device_id?: string
  install_id?: string
  /** 官方客户端 Cookie 罐（伪装用） */
  cookies?: Record<string, string>
  /** 官方客户端 UA（伪装用） */
  userAgent?: string
  /** 官方客户端版本（伪装用） */
  appVersion?: string
}

// ── 会话 id 复用 + 请求间隔 ──────────────────────────────────────
//
// 官方客户端整个会话复用一个 `ses_…`，我们之前每条请求都新造一个——
// 「一次性会话只调一次模型就消失」本身就是自动化特征的强指纹。
// 这里按 runId 之外的时间窗口粘住同一个会话 id，并给连续请求加最小间隔，
// 避免 agent 循环的机械连发。

/** 会话 id 的粘滞窗口：窗口内的请求复用同一个 session id。 */
const SESSION_STICKY_MS = 30 * 60_000
let stickySession: { id: string; at: number } | undefined

/** 取当前应使用的 session id（粘滞窗口内复用）。 */
function currentSessionId(): string {
  const now = Date.now()
  if (stickySession === undefined || now - stickySession.at > SESSION_STICKY_MS) {
    stickySession = { id: trackingId('ses'), at: now }
  } else {
    stickySession.at = now
  }
  return stickySession.id
}

/** 连续请求之间的最小间隔（ms）。官方客户端是人类节奏，不是毫秒级连发。 */
const MIN_REQUEST_GAP_MS = 800
let lastRequestAt = 0

/** 等到距离上一次请求至少 MIN_REQUEST_GAP_MS。 */
export async function respectRequestGap(): Promise<void> {
  const wait = lastRequestAt + MIN_REQUEST_GAP_MS - Date.now()
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
  lastRequestAt = Date.now()
}

/** 把 cookie 罐拼成 Cookie 头值。 */
function cookieHeaderValue(cookies: Record<string, string> | undefined): string | undefined {
  if (cookies === undefined) return undefined
  const pairs = Object.entries(cookies).filter(([, v]) => typeof v === 'string' && v !== '')
  return pairs.length === 0 ? undefined : pairs.map(([k, v]) => `${k}=${v}`).join('; ')
}

/**
 * 组装一条推理请求的完整头集合。
 *
 * ⚠ `body` 必须与传给 fetch 的字节完全一致：网关会重算 bodyHash。
 *
 * ⚠ `runUnitType` **不参与签名**（`computeSignature` 只覆盖 signPath / body /
 *   ts / nonce / appVersion），改它不影响 `X-Superagent-Signature`。
 *
 * @param args.body 实际发送的请求体原始字符串/Buffer
 * @param args.runUnitType 上游 run-unit 类型，默认 `agent_loop`（主推理路径）。
 *   视觉桥调用官方 `image_understanding` 工具时必须传 `tool_call`。
 */
export function buildInferHeaders(args: {
  credential: SignCredential
  body: string | Buffer
  method?: string
  signPath?: string
  runUnitType?: 'agent_loop' | 'tool_call'
}): Record<string, string> {
  const { credential, body } = args
  const token = credential.token
  if (token === undefined || token === '') throw new Error('teleagent: 缺少 X-Token，请先登录')

  const installId = credential.install_id ?? ''
  if (installId === '') throw new Error('teleagent: 缺少 installId（登录凭据不完整）')

  const tsSec = Math.floor(Date.now() / 1000)
  const nonce = randomUUID()
  const signature = computeSignature({ token, installId, tsSec, nonce, body, method: args.method, signPath: args.signPath })

  // 会话 id 粘滞复用（不再每条请求新造）
  const sessionId = currentSessionId()
  const headers: Record<string, string> = {
    'accept': 'text/event-stream',
    'authorization': `Bearer ${CHANNEL_API_KEY}`,
    'cache-control': 'no-cache',
    'content-type': 'application/json',
    'user-agent': credential.userAgent ?? USER_AGENT,
    'x-app-version': credential.appVersion ?? APP_VERSION,
    'x-message-id': trackingId('msg'),
    'x-request-id': uuidv7(),
    'x-route-target': ROUTE_TARGET,
    'x-session-id': sessionId,
    'x-superagent-nonce': nonce,
    'x-superagent-sign-version': SIGN_VERSION,
    'x-superagent-signature': signature,
    'x-superagent-timestamp': String(tsSec),
    'x-teleai-client-type': 'desktop',
    'x-teleai-root-session-id': sessionId,
    'x-teleai-run-unit-type': args.runUnitType ?? 'agent_loop',
    'x-teleai-upstream-request-id': randomUUID(),
    'x-token': token,
  }
  if (credential.device_id !== undefined) headers['x-superagent-device-id'] = credential.device_id
  if (installId !== '') headers['x-superagent-install-id'] = installId
  // 官方客户端 Cookie 罐（之前一个都不带，是最简单的二值特征）
  const cookie = cookieHeaderValue(credential.cookies)
  if (cookie !== undefined) headers['cookie'] = cookie
  const proxyAuth = proxyAuthorizationValue()
  if (proxyAuth !== undefined) headers['proxy-authorization'] = proxyAuth
  return headers
}

/** 业务端点头（user_info / 积分 / 签到）—— 只带 X-Token，**不签名**。 */
export function buildBusinessHeaders(credential: SignCredential): Record<string, string> {
  const headers: Record<string, string> = {
    'accept': 'application/json',
    'x-token': credential.token,
    'x-app-version': APP_VERSION,
    'x-superagent-timestamp': String(Math.floor(Date.now() / 1000)),
    'x-superagent-nonce': randomUUID(),
    'x-route-target': ROUTE_TARGET,
    'user-agent': USER_AGENT,
  }
  if (credential.device_id !== undefined) headers['x-superagent-device-id'] = credential.device_id
  if (credential.install_id !== undefined) headers['x-superagent-install-id'] = credential.install_id
  return headers
}

/** 推理端点完整 URL。 */
export const INFER_URL = API_BASE + INFER_PATH

// ── 本地 TLS 指纹代理（可选，学习研究用）────────────────────────
//
// Node 的 TLS 握手指纹（JA3/JA4）与官方客户端不同且 JS 无法伪造——这是
// 直连式插件最后一块无法修复的检测面。解决方案见 tls-proxy/（Rama +
// BoringSSL 浏览器 profile 重放）：
//
// ```
// shim → 明文 HTTP → 本地 tls-proxy（127.0.0.1:45678）→ 仿指纹连接 → 上游
// ```
//
// 通过 TELEAGENT_PROXY_URL 启用（如 `http://127.0.0.1:45678`）。启用后：
// - 请求发往代理（路径不变；代理改写 authority 并按 profile 重放 TLS）
// - 附加 Proxy-Authorization 头，用户名里的标签（如 `john-ua_chrome`）选择
//   浏览器 profile，与 tls-proxy 的 ProxyAuthLayer 约定一致
// - 签名不受影响：v1 签名只覆盖请求体与固定字段，代理不改动请求体

/** 本地 TLS 指纹代理地址；由 proxy-manager 在插件启动时注入，空串 = 直连。 */
let proxyBaseUrl = process.env.TELEAGENT_PROXY_URL ?? ''

/**
 * 注入运行期代理地址（index.ts 在代理就绪后调用）。
 *
 * 不用模块级常量：代理是**异步**拉起的，模块加载时还不知道它能否起来。
 */
export function setProxyBaseUrl(url: string): void {
  proxyBaseUrl = url
}

/** 当前生效的推理出口（代理或直连）。 */
export function inferUpstreamUrl(): string {
  return proxyBaseUrl !== '' ? proxyBaseUrl + '/superCowork/sapi' + INFER_PATH : API_BASE + INFER_PATH
}

/** profile 标签（对应 rama 内嵌数据库，默认 Chrome）。 */
export const PROXY_PROFILE = process.env.TELEAGENT_PROXY_PROFILE ?? 'john-ua_chrome'

const PROXY_USER = PROXY_PROFILE
const PROXY_PASS = process.env.TELEAGENT_PROXY_PASS ?? 'secret'

/** 经代理时的 Proxy-Authorization 头值（Basic，标签+密码）。 */
function proxyAuthorizationValue(): string | undefined {
  if (proxyBaseUrl === '') return undefined
  return 'Basic ' + Buffer.from(`${PROXY_USER}:${PROXY_PASS}`).toString('base64')
}
