/**
 * TeleAgent → DSH 的 loopback 网关。
 *
 * TeleAgent 的推理端点**本身就是标准 OpenAI 协议**（SSE / `tool_calls` /
 * `usage` / `reasoning_content` 全部一致，2026-11-26 实测 prompt_tokens=39、
 * 无服务端提示词注入），所以这里**不做 SSE 转换**。shim 做四件事：
 *
 *   1. 校验 pi-ai 带来的共享密钥（loopback 上防别的进程乱用）；
 *   2. **视觉桥**：官方 chat-* 档收图片内容块并不可靠（其他档位 400 1210
 *      「content.type 取值范围 ['text']」，chat-pro 还会随机路由到纯文本
 *      后端）。带图请求先由官方专用视觉模型 `vision-standard` 看图产出文字
 *      描述（`run-unit-type: tool_call`，即官方 `image_understanding` 工具的
 *      调用形态），再把 `image_url` 内容块原位替换成描述文本，发给原模型 ——
 *      上游看到的永远是纯文本（见 `bridgeVision`）；
 *
 *      ⚠ 卡片尺寸下限：任一边 < 14px 的图不发上游（官方回
 *      `Image dimensions are too small`），直接降级为占位文本；
 *   3. 对（可能被桥改写过的）请求体**原字节**算 v1 签名，组装 `X-*` 头
 *      （见 sign.ts）；
 *   4. 把上游 Response 原样交回去 —— 绝不读成功响应的流。
 *
 * ```
 * dsh / pi-ai (openai-completions)
 *    │  Authorization: Bearer <本进程随机密钥>
 *    ▼
 * shim (127.0.0.1:随机端口)
 *    │  带图？→ 先调 vision-standard（tool_call）转文字描述（按图片哈希缓存）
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
import {
  NATIVE_IMAGE_MODELS,
  REQUEST_TIMEOUT_MS,
  VISION_BRIDGE_MODEL,
  VISION_BRIDGE_PROMPT,
  VISION_MIN_IMAGE_EDGE,
} from './constants.ts'

export interface ShimLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

export interface ShimOptions {
  /** 取当前登录凭据；没登录返回 undefined */
  credentials: () => Promise<SignCredential | undefined>
  /**
   * 确保指纹代理已就绪（可选）。
   *
   * 代理是**懒加载**的：DSH 启动时并不拉起 exe，真正要出网时才在这里拉。所以
   * 两处 `fetch(inferUpstreamUrl(), …)`（视觉桥 + 主请求）之前都必须先 `await` 它，
   * 否则第一个请求会打到一个还没起来的端口上。
   *
   * 不传则行为与懒加载之前完全一致（代理由 `TELEAGENT_PROXY_URL` 或启动期决定）。
   */
  ensureProxy?: () => Promise<void>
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
  const { credentials, ensureProxy, logger } = options
  const token = randomBytes(32).toString('hex')
  let server: Server | undefined
  let port = 0

  /**
   * 懒加载代理失败时的统一回应。
   *
   * ⚠ 绝不能在这之后「直接发往上游」：代理没起来时直连会让 TLS 指纹裸露，而那
   *   正是这个插件存在的理由。宁可让请求失败并说清原因。
   */
  const sendProxyUnavailable = (res: ServerResponse, error: unknown): void => {
    const message = String((error as Error | undefined)?.message ?? error)
    sendJson(res, 503, {
      error: {
        type: 'upstream_unreachable',
        code: 'proxy_unavailable',
        message: `指纹代理未能启动，本次请求未发出（避免 TLS 指纹裸露）：${message}`,
      },
    })
  }

  /**
   * 等指纹代理就绪；失败返回 false（调用方负责回错并终止请求）。
   *
   * 成功路径必须**在**任何 `fetch(inferUpstreamUrl(), …)` 之前，否则第一个请求
   * 会打到一个还没监听端口的地址上。
   */
  const awaitProxy = async (res: ServerResponse): Promise<boolean> => {
    if (ensureProxy === undefined) return true
    try {
      await ensureProxy()
      return true
    } catch (error) {
      logger?.error('dsh-teleagent-connect: 指纹代理懒加载失败', error)
      if (!res.destroyed && !res.headersSent) sendProxyUnavailable(res, error)
      return false
    }
  }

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
 * 一次视觉模型调用 + 2~5 秒延迟。按 data URL 的 sha256 做键，LRU 上限 100 张
 * （内存缓存，重启后首次重付；描述不落盘——那是用户对话内容）。
 */
const visionCache = new Map<string, string>()
const VISION_CACHE_MAX = 100

/**
 * 从 data URL 里取图片像素宽高 —— 手写最小头解析，支持 PNG / JPEG / WebP。
 *
 * 用途只是「任一边 < 14px 就别发」（官方视觉模型会回
 * `Image dimensions are too small`），所以只解开头一段、不引入解码库。
 * 拿不到（未知格式、非 base64、头被截断）时返回 undefined —— 调用方**保守放行**。
 */
function imageDimensions(dataUrl: string): { width: number; height: number } | undefined {
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return undefined
  if (!/;base64$/i.test(dataUrl.slice(0, comma))) return undefined
  // 只解前 512KB base64（≈384KB 二进制）：三种格式的尺寸都在文件头附近，
  // 这个量也够越过 JPEG 里常见的整块 EXIF（含内嵌缩略图）。
  const slice = dataUrl.slice(comma + 1, comma + 1 + 512 * 1024)
  const buf = Buffer.from(slice, 'base64')
  return pngDimensions(buf) ?? jpegDimensions(buf) ?? webpDimensions(buf)
}

/** PNG：签名 + IHDR（宽高为大端 uint32）。 */
function pngDimensions(b: Buffer): { width: number; height: number } | undefined {
  if (b.length < 24) return undefined
  if (b[0] !== 0x89 || b[1] !== 0x50 || b[2] !== 0x4e || b[3] !== 0x47) return undefined
  // 'IHDR' 必须紧跟在 8 字节签名 + 4 字节长度之后
  if (b.toString('ascii', 12, 16) !== 'IHDR') return undefined
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
}

/** JPEG：扫描段标记，取第一个 SOF（C0–CF 除 C4/C8/CC）里的高宽。 */
function jpegDimensions(b: Buffer): { width: number; height: number } | undefined {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return undefined
  let i = 2
  while (i + 1 < b.length) {
    if (b[i] !== 0xff) {
      i += 1 // 段间填充/垃圾字节
      continue
    }
    const marker = b[i + 1]
    if (marker === 0xff) {
      i += 1 // 标记前的填充 0xFF
      continue
    }
    // 无长度字段的标记：SOI / TEM / RSTn
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2
      continue
    }
    // EOI 或 SOS：走到这里说明压缩数据前没见到 SOF，拿不到尺寸
    if (marker === 0xd9 || marker === 0xda) return undefined
    if (i + 4 > b.length) return undefined
    const len = b.readUInt16BE(i + 2)
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) {
      if (i + 9 > b.length) return undefined
      // SOF 段：+2 长度，+4 精度，+5 高（2 字节），+7 宽（2 字节）
      return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) }
    }
    if (len < 2) return undefined
    i += 2 + len
  }
  return undefined
}

/** WebP：RIFF 容器里第一个块是 VP8X（扩展）/ VP8L（无损）/ VP8（有损）。 */
function webpDimensions(b: Buffer): { width: number; height: number } | undefined {
  if (b.length < 30) return undefined
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WEBP') return undefined
  const fourcc = b.toString('ascii', 12, 16)
  const p = 20 // 跳过 fourcc + chunk size
  if (fourcc === 'VP8X') {
    // flags(1) + reserved(3) + canvasWidth-1(3 LE) + canvasHeight-1(3 LE)
    return { width: b.readUIntLE(p + 4, 3) + 1, height: b.readUIntLE(p + 7, 3) + 1 }
  }
  if (fourcc === 'VP8L') {
    if (b[p] !== 0x2f) return undefined
    const bits = b.readUInt32LE(p + 1) // 14 bit 宽-1 + 14 bit 高-1
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (fourcc === 'VP8 ') {
    // frame tag(3) + 同步码 9D 01 2A + 宽(2 LE, 14 bit) + 高(2 LE, 14 bit)
    if (b[p + 3] !== 0x9d || b[p + 4] !== 0x01 || b[p + 5] !== 0x2a) return undefined
    return { width: b.readUInt16LE(p + 6) & 0x3fff, height: b.readUInt16LE(p + 8) & 0x3fff }
  }
  return undefined
}

/**
 * 从视觉桥响应里拼出完整回答（一次性的工具调用，读完即弃）。
 *
 * 官方 `vision-standard` 是否接受 `stream: true` 未知，所以两种都兼容：
 * `text/event-stream` 按 SSE 帧拼 `delta.content`；普通 JSON 直接取
 * `choices[0].message.content`。判据是响应头而不是内容嗅探。
 */
async function consumeSSEText(res: Response): Promise<string> {
  const contentType = res.headers.get('content-type') ?? ''
  const text = await res.text().catch(() => '')
  if (!/text\/event-stream/i.test(contentType)) {
    // 非流式响应：整包 JSON。上游也可能不声明 content-type，所以按「像不像 SSE」兜底。
    if (!/^\s*(?:data:|event:)/.test(text)) {
      try {
        const message = (JSON.parse(text) as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message
        if (typeof message?.content === 'string') return message.content
      } catch {
        /* 落到下面的 SSE 解析 */
      }
    }
  }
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
 * 让官方专用视觉模型（`VISION_BRIDGE_MODEL`）看一张图并返回文字描述；
 * 失败返回 undefined（调用方注入占位文本）。
 *
 * ⚠ 描述调用本身也是一次带签名的上游推理（`vision-standard` 计费倍率未知）。
 *   缓存命中时零成本。
 * ⚠ 必须同时发 `tool_call` 的 run-unit-type：第三方 dump 官方内核实测，只改
 *   run-unit-type 或只换模型都不生效，两者成对才被当作 `image_understanding`。
 */
async function describeImage(
  dataUrl: string,
  credential: SignCredential,
  signal: AbortSignal,
  ensureProxy: (() => Promise<void>) | undefined,
  logger?: ShimLogger,
): Promise<string | undefined> {
  const key = createHash('sha256').update(dataUrl).digest('hex')
  const cached = visionCache.get(key)
  if (cached !== undefined) return cached

  const size = imageDimensions(dataUrl)
  if (size === undefined) {
    // 保守放行：解不出尺寸（未知格式/非 base64）不阻止请求，只留日志
    logger?.info('dsh-teleagent-connect: 视觉桥未能解析图片尺寸，放行本次看图请求')
  } else if (size.width < VISION_MIN_IMAGE_EDGE || size.height < VISION_MIN_IMAGE_EDGE) {
    logger?.warn(
      `dsh-teleagent-connect: 视觉桥跳过看图：图片 ${size.width}×${size.height} 任一边小于 `
      + `${VISION_MIN_IMAGE_EDGE}px（上游会回 Image dimensions are too small），本次直接降级为占位文本`,
    )
    return undefined
  }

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
    // 懒加载：视觉桥也是一次真实上游请求，代理没就绪就发不出去。
    // `handle` 已经把这条请求拉起来过（它在 `bridgeVision` 之前 await 了），走到这里
    // 通常是 `ensure()` 的零开销短路；独立兜一次是因为本函数是单独的出网点 —— 将来
    // 若被别处调用，不能指望调用方已经拉过代理。
    // 失败只返回 undefined（调用方注入占位文本），**绝不**绕过代理直连。
    if (ensureProxy !== undefined) {
      try {
        await ensureProxy()
      } catch (err) {
        logger?.warn('dsh-teleagent-connect: 视觉桥等代理就绪失败，本次跳过看图', err)
        return undefined
      }
    }
    // 节奏控制：桥调用也是一次真实上游请求，同样受最小间隔约束
    await respectRequestGap()
    // 看图调用没有主请求那层空闲超时保护，单独给 90s 上限：
    // 视觉模型挂起（连接开着不出数据）时不能把整个请求无限期卡住。
    const res = await fetch(inferUpstreamUrl(), {
      method: 'POST',
      headers: buildInferHeaders({ credential, body, runUnitType: 'tool_call' }),
      body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
    })
    if (!res.ok) {
      logger?.warn(`dsh-teleagent-connect: 视觉桥看图失败（HTTP ${res.status}，model=${VISION_BRIDGE_MODEL}）`)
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
 * 命中视觉模型本身时 passthrough（防止自我套娃）；解析失败或没有图片时原样
 * 返回（保持「不必要不重写」）。单图描述失败时注入占位文本 —— 会话继续，
 * 而不是 400 炸掉。
 */
async function bridgeVision(
  raw: string,
  credential: SignCredential,
  signal: AbortSignal,
  ensureProxy: (() => Promise<void>) | undefined,
  logger?: ShimLogger,
): Promise<string> {
  let json: { model?: unknown; messages?: unknown }
  try {
    json = JSON.parse(raw) as typeof json
  } catch {
    return raw
  }
  if (!Array.isArray(json.messages)) return raw
  // 命中视觉模型本身时 passthrough（防止自我套娃）。
  // 另外原生能吃图的档位（chat-flash）也不桥 —— 那档本来就能直接看，做桥属于倒退：
  // 多一次上游调用，还把原图降级成文字。
  if (json.model === VISION_BRIDGE_MODEL) return raw
  if (typeof json.model === 'string' && NATIVE_IMAGE_MODELS.includes(json.model)) return raw

  let replaced = 0
  let described = 0
  for (const message of json.messages as { content?: unknown }[]) {
    if (!Array.isArray(message.content)) continue
    for (let i = 0; i < message.content.length; i++) {
      const part = message.content[i] as { type?: unknown; image_url?: { url?: unknown } }
      if (part?.type !== 'image_url' || typeof part.image_url?.url !== 'string' || part.image_url.url === '') continue
      const description = await describeImage(part.image_url.url, credential, signal, ensureProxy, logger)
      message.content[i] = {
        type: 'text',
        text: description === undefined
          ? '[用户发送了一张图片，但图片识别本次失败。请告诉用户：图片识别服务暂时不可用，可重试或换一个模型。]'
          : `[用户发送了一张图片。图片内容描述：\n${description}\n]`,
      }
      replaced += 1
      if (description !== undefined) described += 1
    }
  }
  if (replaced === 0) return raw
  // 区分「真转述」与「降级占位」：被尺寸检查挡下或看图失败的那几张不算转述
  logger?.info(described > 0
    ? `dsh-teleagent-connect: 视觉桥已转述 ${described}/${replaced} 张图片（经 ${VISION_BRIDGE_MODEL}）`
    : `dsh-teleagent-connect: 视觉桥未转述任何图片（${replaced} 张全部降级为占位文本）`)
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
    // 带图请求先过视觉桥（vision-standard 看图 → 文字描述替换），签名签的是桥改写后的字节。
    if (res.destroyed) return
    // 懒加载：这里就是「真正要用 TeleAgent 模型」的时刻。视觉桥内部那次
    // `fetch(inferUpstreamUrl(), …)` 也在这之后，所以它同样等到了代理就绪。
    if (!(await awaitProxy(res))) return
    // 等代理的这段时间客户端可能已经断开了，别再往下走
    if (res.destroyed) return
    const abort = new AbortController()
    const onClose = (): void => abort.abort()
    res.once('close', onClose)
    const rawBody = (await readBody(req)).toString('utf8')
    // 视觉桥会先打一次上游（vision-standard 看图），它内部已做节奏控制；
    // 主请求的节奏控制放在 fetch 之前（见下方 respectRequestGap）。
    const body = await bridgeVision(rawBody, credential, abort.signal, ensureProxy, logger)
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

