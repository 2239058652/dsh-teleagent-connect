/**
 * TeleAgent → DSH 的 loopback 网关。
 *
 * TeleAgent 的推理端点**本身就是标准 OpenAI 协议**（SSE / `tool_calls` /
 * `usage` / `reasoning_content` 全部一致，2026-11-26 实测 prompt_tokens=39、
 * 无服务端提示词注入），所以这里**不做 SSE 转换**。shim 做四件事：
 *
 *   1. 校验 pi-ai 带来的共享密钥（loopback 上防别的进程乱用）；
 *   2. **视觉桥**：网关只允许 chat-flash 收图片内容块（其他档位 400 1210
 *      「content.type 取值范围 ['text']」，chat-pro 还会随机路由到纯文本
 *      后端）。带图请求先由 chat-flash 看图产出文字描述，再把 `image_url`
 *      内容块原位替换成描述文本，发给原模型 —— 上游看到的永远是纯文本
 *      （见 `bridgeVision`）；
 *   3. 对（可能被桥改写过的）请求体**原字节**算 v1 签名，组装 `X-*` 头
 *      （见 sign.ts）；
 *   4. 把上游 Response 原样交回去 —— 绝不读成功响应的流。
 *
 * ```
 * dsh / pi-ai (openai-completions)
 *    │  Authorization: Bearer <本进程随机密钥>
 *    ▼
 * shim (127.0.0.1:随机端口)
 *    │  带图？→ 先调 chat-flash 转文字描述（按图片哈希缓存）
 *    │  X-Token + X-Superagent-Signature（每次现签）+ 渠道 apiKey …
 *    ▼
 * https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions
 * ```
 *
 * @module dsh-teleagent-connect/shim
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { buildInferHeaders, inferUpstreamUrl, respectRequestGap, type SignCredential } from './sign.ts'
import { REQUEST_TIMEOUT_MS, VISION_BRIDGE_MODEL, VISION_BRIDGE_PROMPT } from './constants.ts'

export interface ShimLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

export interface ShimOptions {
  /** 取当前登录凭据；没登录返回 undefined */
  credentials: () => Promise<SignCredential | undefined>
  logger?: ShimLogger
}

export interface TeleAgentShim {
  ready: Promise<void>
  baseUrl(): string
  token(): string
  close(): Promise<void>
}

const REQUEST_BODY_LIMIT = 64 * 1024 * 1024

/** 流式响应空闲超时：上游长时间不吐字就断开，别把 DSH 挂死。 */
export const STREAM_IDLE_TIMEOUT_MS = 180_000

function readBody(req: IncomingMessage, limit = REQUEST_BODY_LIMIT): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

export function createTeleAgentShim(options: ShimOptions): TeleAgentShim {
  const { credentials, logger } = options
  const token = randomBytes(32).toString('hex')
  let server: Server | undefined
  let port = 0

  const ready = new Promise<void>((resolve, reject) => {
    const active = createServer((req, res) => {
      void handle(req, res).catch((err: unknown) => {
        if (res.destroyed) return
        logger?.error('dsh-teleagent-connect: shim 处理请求失败', err)
        if (!res.headersSent) {
          sendJson(res, 500, { error: { type: 'internal', message: String((err as Error)?.message ?? err) } })
        } else {
          res.end()
        }
      })
    })

    server = active
    active.on('error', reject)
    active.listen(0, '127.0.0.1', () => {
      const addr = active.address()
      if (addr === null || typeof addr === 'string') {
        reject(new Error('shim 监听失败'))
        return
      }
      port = addr.port
      resolve()
    })
  })

// ────────────────────────── 视觉桥 ──────────────────────────

/**
 * 同一张图在会话历史里会随每次请求重放——不缓存的话每轮都要重付一次
 * 极速调用 + 2~5 秒延迟。按 data URL 的 sha256 做键，LRU 上限 100 张
 * （内存缓存，重启后首次重付；描述不落盘——那是用户对话内容）。
 */
const visionCache = new Map<string, string>()
const VISION_CACHE_MAX = 100

/** 从 SSE 响应里拼出完整回答（flash 看图调用是一次性消耗，读完即弃）。 */
async function consumeSSEText(res: Response): Promise<string> {
  const text = await res.text().catch(() => '')
  let out = ''
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (payload === '' || payload === '[DONE]') continue
    try {
      const delta = (JSON.parse(payload) as { choices?: { delta?: { content?: unknown } }[] }).choices?.[0]?.delta
      if (typeof delta?.content === 'string') out += delta.content
    } catch {
      /* 跳过坏帧 */
    }
  }
  return out
}

/**
 * 让 chat-flash 看一张图并返回文字描述；失败返回 undefined（调用方注入占位文本）。
 *
 * ⚠ 描述调用本身也是一次带签名的上游推理（flash 档计费）。缓存命中时零成本。
 */
async function describeImage(
  dataUrl: string,
  credential: SignCredential,
  signal: AbortSignal,
  logger?: ShimLogger,
): Promise<string | undefined> {
  const key = createHash('sha256').update(dataUrl).digest('hex')
  const cached = visionCache.get(key)
  if (cached !== undefined) return cached

  const body = JSON.stringify({
    model: VISION_BRIDGE_MODEL,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: VISION_BRIDGE_PROMPT },
        { type: 'image_url', image_url: { url: dataUrl } },
      ],
    }],
    stream: true,
  })
  try {
    // 节奏控制：桥调用也是一次真实上游请求，同样受最小间隔约束
    await respectRequestGap()
    // 看图调用没有主请求那层空闲超时保护，单独给 90s 上限：
    // flash 挂起（连接开着不出数据）时不能把整个请求无限期卡住。
    const res = await fetch(inferUpstreamUrl(), {
      method: 'POST',
      headers: buildInferHeaders({ credential, body }),
      body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
    })
    if (!res.ok) {
      logger?.warn(`dsh-teleagent-connect: 视觉桥看图失败（HTTP ${res.status}）`)
      return undefined
    }
    const description = (await consumeSSEText(res)).trim()
    if (description === '') {
      logger?.warn('dsh-teleagent-connect: 视觉桥看图返回空描述')
      return undefined
    }
    // LRU：先删再放，让 Map 的插入序充当访问序
    visionCache.delete(key)
    visionCache.set(key, description)
    if (visionCache.size > VISION_CACHE_MAX) {
      const oldest = visionCache.keys().next().value
      if (oldest !== undefined) visionCache.delete(oldest)
    }
    return description
  } catch (err) {
    logger?.warn('dsh-teleagent-connect: 视觉桥看图异常', err)
    return undefined
  }
}

/**
 * 视觉桥入口：把请求体里所有图片内容块替换成文字描述。
 *
 * 只对**非桥模型**生效（flash 本身 passthrough，防止自我套娃）；解析失败或
 * 没有图片时原样返回（保持「不必要不重写」）。单图描述失败时注入占位文本
 * —— 会话继续，而不是 400 炸掉。
 */
async function bridgeVision(
  raw: string,
  credential: SignCredential,
  signal: AbortSignal,
  logger?: ShimLogger,
): Promise<string> {
  let json: { model?: unknown; messages?: unknown }
  try {
    json = JSON.parse(raw) as typeof json
  } catch {
    return raw
  }
  if (json.model === VISION_BRIDGE_MODEL || !Array.isArray(json.messages)) return raw

  let replaced = 0
  for (const message of json.messages as { content?: unknown }[]) {
    if (!Array.isArray(message.content)) continue
    for (let i = 0; i < message.content.length; i++) {
      const part = message.content[i] as { type?: unknown; image_url?: { url?: unknown } }
      if (part?.type !== 'image_url' || typeof part.image_url?.url !== 'string' || part.image_url.url === '') continue
      const description = await describeImage(part.image_url.url, credential, signal, logger)
      message.content[i] = {
        type: 'text',
        text: description === undefined
          ? '[用户发送了一张图片，但图片识别本次失败。请告诉用户：图片识别服务暂时不可用，可重试或切换到极速(chat-flash)模型。]'
          : `[用户发送了一张图片。图片内容描述：\n${description}\n]`,
      }
      replaced += 1
    }
  }
  if (replaced === 0) return raw
  logger?.info(`dsh-teleagent-connect: 视觉桥已转述 ${replaced} 张图片（经 ${VISION_BRIDGE_MODEL}）`)
  return JSON.stringify(json)
}

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // 鉴权：pi-ai 会带 Authorization: Bearer <token>
    const auth = String(req.headers.authorization ?? '')
    const presented = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    if (!safeEqual(presented, token)) {
      sendJson(res, 401, { error: { type: 'unauthorized', message: 'shim token 不匹配' } })
      return
    }

    const url = req.url ?? '/'
    if (!/\/chat\/completions\b/.test(url)) {
      sendJson(res, 404, { error: { type: 'not_found', message: `shim 不处理 ${url}` } })
      return
    }

    const credential = await credentials()
    if (credential === undefined) {
      sendJson(res, 401, {
        error: {
          type: 'unauthorized',
          code: 'not_signed_in',
          message: '尚未登录 TeleAgent，请在设置 → 插件 → TeleAgent 里粘贴 token 登录。',
        },
      })
      return
    }

    // ⚠ 签名覆盖请求体原字节：先读全量 body，再签同一个字符串。
    // 带图请求先过视觉桥（flash 看图 → 文字描述替换），签名签的是桥改写后的字节。
    if (res.destroyed) return
    const abort = new AbortController()
    const onClose = (): void => abort.abort()
    res.once('close', onClose)
    const rawBody = (await readBody(req)).toString('utf8')
    // 视觉桥会先打一次上游（flash 看图），它内部已做节奏控制；
    // 主请求的节奏控制放在 fetch 之前（见下方 respectRequestGap）。
    const body = await bridgeVision(rawBody, credential, abort.signal, logger)
    await respectRequestGap()
    const headers = buildInferHeaders({ credential, body })

    let timer: ReturnType<typeof setTimeout> | undefined
    const clearIdle = (): void => clearTimeout(timer)
    const waitFor = async <T>(pending: Promise<T>): Promise<T> => {
      timer = setTimeout(() => abort.abort(new Error('TeleAgent 上游响应超时')), STREAM_IDLE_TIMEOUT_MS)
      try {
        return await pending
      } finally {
        clearIdle()
      }
    }
    try {
      const upstream = await waitFor(fetch(inferUpstreamUrl(), {
        method: 'POST',
        headers,
        body,
        // 客户端断开或上游超时（120s 无进展）都会中止请求
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      }))
      if (upstream.ok) {
        await pipeThrough(upstream, res, abort.signal, waitFor)
        return
      }
      await sendUpstreamError(upstream, res, waitFor)
    } catch (err) {
      if (res.destroyed) return
      if (res.headersSent) {
        logger?.warn('dsh-teleagent-connect: 上游流中断', err)
        res.destroy()
        return
      }
      sendJson(res, 503, {
        error: {
          type: 'upstream_unreachable',
          code: 'upstream_unreachable',
          message: `连不上 TeleAgent 网关：${String((abort.signal.reason as Error | undefined)?.message ?? (err as Error)?.message ?? err)}`,
        },
      })
    } finally {
      clearIdle()
      res.off('close', onClose)
      if (!res.writableEnded) abort.abort()
    }
  }

  async function sendUpstreamError(
    upstream: Response,
    res: ServerResponse,
    waitFor: <T>(pending: Promise<T>) => Promise<T>,
  ): Promise<void> {
    // 错误路径读错误体；成功流始终逐块转发。
    const text = await waitFor(upstream.text())

    if (upstream.status === 401 || /40104|40103|unsupported sign version|time.*sync|登录已过期|未登录/i.test(text)) {
      sendJson(res, 401, {
        error: {
          type: 'sign_in_expired',
          code: 'sign_in_expired',
          message: `TeleAgent 登录态或签名无效（HTTP ${upstream.status}），请在设置 → 插件 → TeleAgent 重新粘贴 token。${text.slice(0, 200)}`,
        },
      })
      return
    }

    if (upstream.status === 402 || /insufficient|积分不足|quota/i.test(text)) {
      sendJson(res, 402, {
        error: {
          type: 'insufficient_quota',
          code: 'insufficient_quota',
          message: `TeleAgent 积分不足：${text.slice(0, 300)}`,
        },
      })
      return
    }

    // 其余错误原样透出（含上游 JSON 体），模型级错误交给上层处理
    res.writeHead(upstream.status, {
      'content-type': upstream.headers.get('content-type') ?? 'application/json',
    })
    res.end(text || null)
  }

  /**
   * 把上游响应原样交回客户端。
   *
   * ⚠ 绝不在转发里解析/缓冲整条流 —— 字节原样写。
   */
  async function pipeThrough(
    upstream: Response,
    res: ServerResponse,
    signal: AbortSignal,
    waitFor: <T>(pending: Promise<T>) => Promise<T>,
  ): Promise<void> {
    const headers: Record<string, string> = {}
    const ct = upstream.headers.get('content-type') ?? ''
    headers['content-type'] = ct === '' ? 'text/event-stream; charset=utf-8' : ct
    headers['cache-control'] = 'no-cache'
    res.writeHead(upstream.status, headers)
    if (upstream.body === null) {
      res.end()
      return
    }
    res.flushHeaders()
    const reader = upstream.body.getReader()
    try {
      while (true) {
        signal.throwIfAborted()
        const { done, value } = await waitFor(reader.read())
        if (done) break
        if (value !== undefined && !res.write(value)) await once(res, 'drain', { signal })
      }
      res.end()
    } finally {
      void reader.cancel().catch(() => {})
    }
  }

  return {
    ready,
    baseUrl: () => `http://127.0.0.1:${port}`,
    token: () => token,
    close: async () => {
      const active = server
      if (active === undefined) return
      server = undefined
      await ready.catch(() => {})
      await new Promise<void>((resolve) => {
        active.close(() => resolve())
        active.closeAllConnections()
      })
    },
  }
}

