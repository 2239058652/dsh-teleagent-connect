/**
 * 同源路由：设置卡片的读写入口。
 *
 * 登录态只经由这些路由进出，且**永不回显完整 token** —— `GET /status` 只返回
 * 「登没登」和打码片段，避免页面脚本或日志把完整凭据带出去。
 *
 * 登录方式：粘贴 token。支持三种形态 —— 裸 X-Token、cookie 字符串、整条
 * Copy as cURL（自动提取其中的 x-token）。Token 从哪拿：浏览器登录
 * agent.teleai.com.cn 后，DevTools → Network → 任一 `/superCowork/sapi/` 请求
 * 的请求头 `X-Token`（约 30 天有效）。
 *
 * @module dsh-teleagent-connect/web
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { ProxyState } from './proxy-manager.ts'
import { tokenExpiresAtMs, loadClientIds, saveClientIds, type TeleAgentAuthStore, type TeleAgentCredential } from './auth.ts'
import { fetchCheckinStatus, fetchBalance, fetchTodayUsage, fetchUserInfo, claimDailyCheckin, type Balance, type TodayUsage } from './upstream.ts'
import { allModels, modelView } from './catalog.ts'
import { signingKeyOf, type SignCredential } from './sign.ts'

export const TELEAGENT_STATUS_PATH = '/api/teleagent/status'
export const TELEAGENT_LOGIN_PATH = '/api/teleagent/login'
export const TELEAGENT_LOGOUT_PATH = '/api/teleagent/logout'
export const TELEAGENT_WALLET_PATH = '/api/teleagent/wallet'
export const TELEAGENT_CLAIM_PATH = '/api/teleagent/claim'
/** 手动拉起指纹代理：代理是懒加载的，这是它的手动入口（与首次请求同一个 `ensure()`）。 */
export const TELEAGENT_PROXY_START_PATH = '/api/teleagent/proxy/start'

const BODY_LIMIT = 1024 * 1024

function readJsonBody(req: IncomingMessage, limit = BODY_LIMIT): Promise<unknown> {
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
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        resolve(raw === '' ? {} : JSON.parse(raw))
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

/** token 打码：只留前 4 后 4，够用户确认是哪份即可 */
function maskToken(token: string | undefined): string {
  if (token === undefined || token === '') return ''
  return token.length <= 12 ? '…' : `${token.slice(0, 4)}…${token.slice(-4)}`
}

/**
 * 从粘贴内容里提取 X-Token。支持三种形态（懒人友好，按宽松度递进）：
 *
 *   1. 裸 token（`Em9xR4:eyJ…` 两段点分 JWT）
 *   2. cookie 字符串（`…; x-token=…` 或 `operationToken=…`）
 *   3. 整条 cURL / PowerShell Cookie 脚本
 *
 * 优先取 X-Token 请求头或 cookie，其次兼容 operationToken，最后接受裸 token。
 * 不把整段 cURL 或 cookie 中其它字段的 JWT 当作 X-Token。
 */
export function extractToken(pasted: string): string | undefined {
  const shape = String.raw`([A-Za-z0-9_-]{2,}:eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)`
  const boundary = `(?=$|[\\s;'\"])`
  const header = new RegExp(`(?:^|[\\s'\"])x-token:[ \\t]*${shape}${boundary}`, 'i')
  const cookie = new RegExp(`(?:^|[\\s;'\"])x-token=[ \\t]*${shape}${boundary}`, 'i')
  const operationToken = new RegExp(`(?:^|[\\s;'\"])operationToken=[ \\t]*${shape}${boundary}`, 'i')
  const powershellCookie = new RegExp(
    `(?:System\\.Net\\.)?Cookie\\s*\\(\\s*[\"'](?:x-token|operationToken)[\"']\\s*,\\s*[\"']${shape}${boundary}`,
    'i',
  )
  return header.exec(pasted)?.[1]
    ?? cookie.exec(pasted)?.[1]
    ?? operationToken.exec(pasted)?.[1]
    ?? powershellCookie.exec(pasted)?.[1]
    ?? new RegExp(`^${shape}$`).exec(pasted.trim())?.[1]
}

/** 从粘贴内容解析出的伪装材料。 */
export interface ExtractedTraffic {
  cookies?: Record<string, string>
  deviceId?: string
  installId?: string
  userAgent?: string
  appVersion?: string
}

/** 解析 cookie 字符串为键值对。 */
function parseCookies(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of raw.split(';')) {
    const item = part.trim()
    if (item === '') continue
    const eq = item.indexOf('=')
    if (eq <= 0) continue
    out[item.slice(0, eq).trim()] = item.slice(eq + 1).trim()
  }
  return out
}

/** 从任意头部形态里取某个 header 的值（`-H 'name: value'`）。 */
function headerValue(pasted: string, name: string): string | undefined {
  const re = new RegExp(`(?:-H|--header)\\s+["']${name}\\s*:\\s*([^"']*)["']`, 'i')
  const m = re.exec(pasted)
  const v = m?.[1]?.trim()
  return v === undefined || v === '' ? undefined : v
}

/**
 * 从粘贴的整条 cURL 里解析「伪装成官方客户端」所需的全部材料。
 *
 * 官方客户端每个请求都带一整罐 cookie 与固定 UA/版本号；只带 token 裸调是
 * 最简单可识别的自动化特征。这里尽可能把可复制的真实值捞出来。
 */
export function extractTraffic(pasted: string): ExtractedTraffic {
  const out: ExtractedTraffic = {}

  // 1) cookie：-b '…' / --cookie '…'；也兼容直接粘贴的 cookie 串
  const normalized = pasted.trim()
    .replace(/^(?:复制)?cookie(?=\s*:|\s+)/i, '')
    .replace(/^:\s*/, '')
  const cookieMatch = /(?:-b|--cookie)\s+["']([^"']+)["']/i.exec(pasted)
  const isCookieString = /^(?:[-!#$%&'*+.^_`|~0-9A-Za-z]+=[^;\r\n]*)(?:;\s*[-!#$%&'*+.^_`|~0-9A-Za-z]+=[^;\r\n]*)*$/.test(normalized)
  const cookieRaw =
    cookieMatch?.[1] ?? (pasted.includes('curl ') ? undefined : isCookieString ? normalized : undefined)
  const cookies: Record<string, string> = cookieRaw === undefined ? {} : parseCookies(cookieRaw)
  const powershellCookie = /(?:System\.Net\.)?Cookie\s*\(\s*["']([^"']+)["']\s*,\s*["']([^"']*)["']/gi
  for (const match of pasted.matchAll(powershellCookie)) cookies[match[1]!] = match[2]!
  if (Object.keys(cookies).length > 0) {
    out.cookies = cookies
  }

  // 2) 真实设备 id / 安装 id（官方客户端确实会带这两个头）
  out.deviceId = headerValue(pasted, 'x-superagent-device-id')
  out.installId = headerValue(pasted, 'x-superagent-install-id')

  // 3) UA 与版本号
  out.userAgent = headerValue(pasted, 'user-agent')
  out.appVersion = headerValue(pasted, 'x-app-version')

  for (const key of Object.keys(out) as (keyof ExtractedTraffic)[]) {
    if (out[key] === undefined) delete out[key]
  }
  return out
}

export interface TeleAgentWebOptions {
  store: TeleAgentAuthStore
  /** 模型禁用清单读写（写进插件自己的文件） */
  settings: {
    blockedIds: () => readonly string[]
    setBlocked: (ids: string[]) => Promise<void>
  }
  /**
   * 指纹代理的实时状态（可选：不传就不在 /status 里带 proxy 字段）。
   *
   * 之所以是函数而不是快照对象：代理进程可能在运行几小时后崩掉，插件会静默
   * 降级直连，用户从任何地方都看不出来。只有每次请求现探，卡片才可能显示真相。
   */
  proxyState?: () => Promise<ProxyState>
  /**
   * 手动拉起指纹代理（可选：不传就不提供该路由）。
   *
   * 代理是懒加载的 —— 首次调用模型时才 spawn。卡片上的「立即拉起」按钮走这里，
   * 与 shim 内部用的是同一个 `ensure()`，所以并发点两下也只会 spawn 一次。
   * 失败时它抛错，错误信息原样给用户看（不吞、不降级）。
   */
  startProxy?: () => Promise<void>
  logger?: { info(...a: unknown[]): void; warn(...a: unknown[]): void; error(...a: unknown[]): void }
}

export function registerTeleAgentRoutes(ctx: Context, options: TeleAgentWebOptions): void {
  const { store, settings, proxyState, startProxy, logger } = options

  // 借用 DSH 的浏览器会话、Host 与 Origin 校验；服务缺失时拒绝请求。
  type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  const register = (path: string, method: 'GET' | 'POST', handler: Handler): (() => void) =>
    ctx.webServer.register({
      kind: 'exact',
      path,
      auth: path === TELEAGENT_LOGIN_PATH ? 'anonymous' : 'required',
      handler: async (req, res) => {
        try {
          if (req.method !== method) {
            res.setHeader('allow', method)
            sendJson(res, 405, { ok: false, error: 'method not allowed' })
            return
          }
          await handler(req, res)
        } catch (error) {
          logger?.error('dsh-teleagent-connect: 路由处理失败', { path, error })
          if (!res.headersSent && !res.destroyed) {
            sendJson(res, 500, { ok: false, error: 'TeleAgent 请求处理失败，请查看 DSH 日志。' })
          }
        }
      },
    })

  ctx.effect(() => {
    // 余额 + 今日用量的短缓存：hub 总览会轮询 /status，不加缓存的话每次轮询
    // 都要打两次上游（userCenter + stats/overview）。60s 内直接复用，
    // 失败结果也缓存同样时长，避免上游抖动时被轮询放大。
    let walletCache: { at: number; balance?: Balance; usage?: TodayUsage } | undefined
    const WALLET_TTL_MS = 60_000
    const refreshWalletCache = async (credential: SignCredential): Promise<void> => {
      const [balance, usage] = await Promise.all([
        fetchBalance(credential).catch(() => undefined),
        fetchTodayUsage(credential).catch(() => undefined),
      ])
      walletCache = { at: Date.now(), ...(balance === undefined ? {} : { balance }), ...(usage === undefined ? {} : { usage }) }
    }

    const disposeStatus = register(TELEAGENT_STATUS_PATH, 'GET', async (_req, res) => {
      const credential = await store.load()
      const blocked = settings.blockedIds()
      // 未登录不取余额；已登录且缓存过期才打上游
      if (credential !== undefined && (walletCache === undefined || Date.now() - walletCache.at > WALLET_TTL_MS)) {
        await refreshWalletCache(credential).catch(() => {})
      }
      const cached = credential === undefined ? undefined : walletCache
      // 代理状态现探（进程可能已崩，降级直连是静默的）；探测本身失败不能让
      // 整个 /status 挂掉 —— 卡片连登录态都读不到比看不到代理更糟。
      // 用 Promise.resolve().then 而不是 `proxyState().catch()`：后者只兜异步
      // 拒绝，实现若同步 throw，异常会在拿到 promise 之前就冒出去，handler 于是
      // 一个字节都没写（真实 webserver 会兜成 400 空体）。
      const proxy = proxyState === undefined
        ? undefined
        : await Promise.resolve()
            .then(() => proxyState())
            .catch(
              (error: unknown): ProxyState => {
                logger?.warn('dsh-teleagent-connect: 代理状态探测失败', error)
                return { available: false, baseUrl: '', detail: '代理状态探测失败' }
              },
            )
      sendJson(res, 200, {
        signedIn: credential !== undefined,
        ...(proxy === undefined ? {} : { proxy }),
        ...(credential === undefined
          ? {}
          : {
              accountId: credential.accountId,
              accountName: credential.accountName,
              phone: credential.phone,
              token: maskToken(credential.token),
              deviceId: maskToken(credential.device_id),
              installId: maskToken(credential.install_id),
              expiresAt: credential.expiresAt,
              ...(cached?.balance === undefined ? {} : { balance: cached.balance }),
              ...(cached?.usage === undefined ? {} : { usage: cached.usage }),
            }),
        models: allModels().map((model) => modelView(model, blocked.includes(model.id))),
      })
    })

    // 粘贴 token 登录：先调 user_info 验证，再落盘
    const disposeLogin = register(TELEAGENT_LOGIN_PATH, 'POST', async (req, res) => {
      const parsed = await readJsonBody(req).catch(() => undefined)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON 对象或过大' })
        return
      }
      const body = parsed as { token?: unknown }
      // 支持三种粘贴形态：裸 token / cookie 字符串 / 整条 cURL（自动提取）
      const token = typeof body.token === 'string' ? extractToken(body.token) : undefined
      if (token === undefined) {
        sendJson(res, 400, {
          ok: false,
          error:
            '没找到 token：可以粘贴 ① 裸 X-Token（Em9xR4:eyJ…）② cookie 字符串 ③ Network 里 Copy as cURL 的整条内容 —— 插件会自动提取 x-token。',
        })
        return
      }
      // 形状预检：必须能取出 JWT 第 3 段，否则签名必败
      try {
        if (signingKeyOf(token) === '') throw new Error('empty')
      } catch {
        sendJson(res, 400, {
          ok: false,
          error: 'token 形状不对：X-Token 应为 `<tenant>:<JWT>`（JWT 含 3 段）。',
        })
        return
      }

      // device_id / install_id：优先用 cURL 里官方客户端的真实值（我们是伪装成
      // 那个客户端），其次沿用 ids 文件/旧登录态，都没有才新生成。
      const traffic = typeof body.token === 'string' ? extractTraffic(body.token) : {}
      const prev = await store.load()
      const savedIds = await loadClientIds()
      // ⚠ 跨账号防护：ids 文件里的设备身份只对**同一账号**有效。若此次登录的
      //   账号与上次不同（或上次未知），绝不能沿用旧设备 id —— 那等于让两个
      //   账号共享同一个设备指纹，是平台判定「账号关联」的最强信号。
      const sameAccount = prev !== undefined && prev.accountId !== undefined
      const reusableIds = sameAccount ? savedIds : undefined
      const candidate: TeleAgentCredential = {
        token,
        device_id: traffic.deviceId ?? reusableIds?.device_id ?? crypto.randomUUID(),
        install_id: traffic.installId ?? reusableIds?.install_id ?? crypto.randomUUID(),
        ...(traffic.cookies === undefined ? {} : { cookies: traffic.cookies }),
        ...(traffic.userAgent === undefined ? {} : { userAgent: traffic.userAgent }),
        ...(traffic.appVersion === undefined ? {} : { appVersion: traffic.appVersion }),
      }
      const info = await fetchUserInfo(candidate)
      if (info === undefined) {
        sendJson(res, 401, {
          ok: false,
          error: 'token 无效或已过期（user_info 校验失败）。请在网页版重新登录后复制新的 x-token。',
        })
        return
      }
      // 换号时必须换设备身份（除非 cURL 自带真实值）
      const accountChanged = prev !== undefined && prev.accountId !== undefined && prev.accountId !== info.accountId
      if (accountChanged && traffic.deviceId === undefined) {
        logger?.warn(
          `dsh-teleagent-connect: 检测到账号切换（${prev?.accountId} → ${info.accountId}），` +
            '已重新生成设备身份，避免账号关联',
        )
      }
      // 验证通过后才固化 ids：之后的退出登录/重新登录都复用这一对
      await saveClientIds({ device_id: candidate.device_id, install_id: candidate.install_id })
      const expiresAt = tokenExpiresAtMs(token)
      await store.save({
        ...candidate,
        accountId: info.accountId,
        accountName: info.accountName,
        ...(info.phone === undefined ? {} : { phone: info.phone }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
      })
      const cookieCount = Object.keys(candidate.cookies ?? {}).length
      logger?.info(
        `dsh-teleagent-connect: 登录成功 ${info.accountName}（${info.accountId}）；` +
          `已伪装 ${cookieCount} 个 cookie${traffic.deviceId === undefined ? '，设备 id 为自造' : '，设备 id 取自官方客户端'}`,
      )
      sendJson(res, 200, {
        ok: true,
        account: info.accountName,
        ...(expiresAt === undefined ? {} : { expiresAt }),
        disguised: { cookies: cookieCount, realDeviceId: traffic.deviceId !== undefined },
      })
    })

    const disposeLogout = register(TELEAGENT_LOGOUT_PATH, 'POST', async (_req, res) => {
      await store.clear()
      sendJson(res, 200, { ok: true })
    })

    // 积分余额 + 签到状态 + 今日用量（一次拉齐，卡片/徽标共用）。
    // 复用 /status 的 60s 缓存：卡片 mount 时先打 /status 再打 /wallet，
    // 不复用的话同一秒内会把 userCenter/stats 打两遍。
    const disposeWallet = register(TELEAGENT_WALLET_PATH, 'GET', async (_req, res) => {
      const credential = await store.load()
      if (credential === undefined) {
        sendJson(res, 400, { ok: false, error: '尚未登录 TeleAgent' })
        return
      }
      try {
        if (walletCache === undefined || Date.now() - walletCache.at > WALLET_TTL_MS) {
          await refreshWalletCache(credential).catch(() => {})
        }
        const balance = walletCache?.balance
        if (balance === undefined) throw new Error('积分余额读取失败')
        const checkin = await fetchCheckinStatus(credential).catch(() => undefined)
        sendJson(res, 200, {
          ok: true,
          balance,
          ...(walletCache?.usage === undefined ? {} : { usage: walletCache.usage }),
          ...(checkin === undefined ? {} : { checkin }),
        })
      } catch (err) {
        sendJson(res, 502, { ok: false, error: String((err as Error)?.message ?? err) })
      }
    })

    // 领取每日签到积分
    const disposeClaim = register(TELEAGENT_CLAIM_PATH, 'POST', async (req, res) => {
      const credential = await store.load()
      if (credential === undefined) {
        sendJson(res, 400, { ok: false, error: '尚未登录 TeleAgent' })
        return
      }
      try {
        const result = await claimDailyCheckin(credential)
        sendJson(res, 200, { ok: true, ...result })
      } catch (err) {
        sendJson(res, 502, { ok: false, error: String((err as Error)?.message ?? err) })
      }
    })

    // 模型启停（卡片上的开关）
    const disposeOptions = register(`${TELEAGENT_STATUS_PATH}/options`, 'POST', async (req, res) => {
      const parsed = await readJsonBody(req).catch(() => undefined)
      const body = (parsed ?? {}) as { disabledModels?: unknown }
      if (!Array.isArray(body.disabledModels)) {
        sendJson(res, 400, { ok: false, error: 'disabledModels 必须是字符串数组' })
        return
      }
      try {
        await settings.setBlocked(
          body.disabledModels.filter((x): x is string => typeof x === 'string' && x !== ''),
        )
        sendJson(res, 200, { ok: true, disabledModels: settings.blockedIds() })
      } catch (err) {
        sendJson(res, 500, { ok: false, error: String((err as Error)?.message ?? err) })
      }
    })

    // 手动拉起指纹代理（卡片上的「立即拉起」）。
    // 鉴权由上面的 `register()` 统一做（同源 + DSH 会话校验），与其他路由一致。
    // 没传 startProxy 时不注册该路由：404 比一个假的 200 更诚实。
    const disposeProxyStart = startProxy === undefined
      ? (): void => {}
      : register(TELEAGENT_PROXY_START_PATH, 'POST', async (_req, res) => {
          try {
            // 等它自己就绪再回：前端拿到 200 后紧接着轮询 /status 就能看到「运行中」，
            // 不用自己再猜等多久（拉起最多 10 秒）。
            await startProxy()
            sendJson(res, 200, { ok: true })
          } catch (err) {
            logger?.warn('dsh-teleagent-connect: 手动拉起指纹代理失败', err)
            sendJson(res, 503, { ok: false, error: String((err as Error)?.message ?? err) })
          }
        })

    return () => {
      disposeStatus()
      disposeLogin()
      disposeLogout()
      disposeWallet()
      disposeClaim()
      disposeOptions()
      disposeProxyStart()
    }
  }, 'dsh-teleagent-connect: web routes')
}
