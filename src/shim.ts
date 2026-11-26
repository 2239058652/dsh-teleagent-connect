/**
 * TeleAgent → DSH 的 loopback 网关。
 *
 * TeleAgent 的推理端点**本身就是标准 OpenAI 协议**（SSE / `tool_calls` /
 * `usage` / `reasoning_content` 全部一致，2026-11-26 实测 prompt_tokens=39、
 * 无服务端提示词注入），所以这里**不做任何请求体归一化、不做 SSE 转换**。
 * shim 只做三件事：
 *
 *   1. 校验 pi-ai 带来的共享密钥（loopback 上防别的进程乱用）；
 *   2. 对请求体**原字节**算 v1 签名，组装 `X-*` 头（见 sign.ts）；
 *   3. 把上游 Response 原样交回去 —— 绝不读成功响应的流。
 *
 * ```
 * dsh / pi-ai (openai-completions)
 *    │  Authorization: Bearer <本进程随机密钥>
 *    ▼
 * shim (127.0.0.1:随机端口)
 *    │  X-Token + X-Superagent-Signature（每次现签）+ 渠道 apiKey …
 *    ▼
 * https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions
 * ```
 *
 * @module dsh-teleagent-connect/shim
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { buildInferHeaders, INFER_URL, type SignCredential } from './sign.ts'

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
    const body = (await readBody(req)).toString('utf8')
    const headers = buildInferHeaders({ credential, body })

    if (res.destroyed) return
    const abort = new AbortController()
    const onClose = (): void => abort.abort()
    res.once('close', onClose)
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
      const upstream = await waitFor(fetch(INFER_URL, {
        method: 'POST',
        headers,
        body,
        signal: abort.signal,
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
