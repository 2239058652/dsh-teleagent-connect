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
import { tokenExpiresAtMs, loadClientIds, saveClientIds, type TeleAgentAuthStore, type TeleAgentCredential } from './auth.ts'
import { fetchCheckinStatus, fetchBalance, fetchUserInfo, claimDailyCheckin } from './upstream.ts'
import { allModels, modelView } from './catalog.ts'
import { signingKeyOf } from './sign.ts'

export const TELEAGENT_STATUS_PATH = '/api/teleagent/status'
export const TELEAGENT_LOGIN_PATH = '/api/teleagent/login'
export const TELEAGENT_LOGOUT_PATH = '/api/teleagent/logout'
export const TELEAGENT_WALLET_PATH = '/api/teleagent/wallet'
export const TELEAGENT_CLAIM_PATH = '/api/teleagent/claim'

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
 *   2. cookie 字符串（`…; x-token=Em9xR4:eyJ…; …`）
 *   3. 整条 cURL（`-b '…x-token=…'` 或 `-H 'x-token: …'`，甚至 `X-Token` 头）
 *
 * 统一用 JWT 形状的正则抓第一个 `租户:eyJ…` 结构，其余内容（引号、分号、
 * 请求头名）全部忽略。抓不到返回 undefined。
 */
export function extractToken(pasted: string): string | undefined {
  const match = /([A-Za-z0-9_-]{2,}:(eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+))/.exec(pasted)
  return match?.[1]
}

export interface TeleAgentWebOptions {
  store: TeleAgentAuthStore
  /** 模型禁用清单读写（写进插件自己的文件） */
  settings: {
    blockedIds: () => readonly string[]
    setBlocked: (ids: string[]) => Promise<void>
  }
  logger?: { info(...a: unknown[]): void; warn(...a: unknown[]): void; error(...a: unknown[]): void }
}

export function registerTeleAgentRoutes(ctx: Context, options: TeleAgentWebOptions): void {
  const { store, settings, logger } = options

  ctx.effect(() => {
    const disposeStatus = ctx.webServer.register({
      kind: 'exact',
      path: TELEAGENT_STATUS_PATH,
      handler: async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
        const credential = await store.load()
        const blocked = settings.blockedIds()
        sendJson(res, 200, {
          signedIn: credential !== undefined,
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
              }),
          models: allModels().map((model) => modelView(model, blocked.includes(model.id))),
        })
      },
    })

    // 粘贴 token 登录：先调 user_info 验证，再落盘
    const disposeLogin = ctx.webServer.register({
      kind: 'exact',
      path: TELEAGENT_LOGIN_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        const parsed = await readJsonBody(req).catch(() => undefined)
        if (parsed === undefined) {
          sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON 或过大' })
          return
        }
        const body = parsed as { token?: string }
        // 支持三种粘贴形态：裸 token / cookie 字符串 / 整条 cURL（自动提取）
        const token = extractToken(String(body.token ?? '').trim()) ?? ''
        if (token === '') {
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

        // device_id / install_id：优先沿用 ids 文件，其次沿用旧登录态，都没有才新生成
        // （换设备身份会提高风控命中率，退出登录也不应该换）
        const prev = await store.load()
        const savedIds = await loadClientIds()
        const candidate: TeleAgentCredential = {
          token,
          device_id: savedIds?.device_id ?? prev?.device_id ?? crypto.randomUUID(),
          install_id: savedIds?.install_id ?? prev?.install_id ?? crypto.randomUUID(),
        }
        const info = await fetchUserInfo(candidate)
        if (info === undefined) {
          sendJson(res, 401, {
            ok: false,
            error: 'token 无效或已过期（user_info 校验失败）。请在网页版重新登录后复制新的 x-token。',
          })
          return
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
        logger?.info(`dsh-teleagent-connect: 登录成功 ${info.accountName}（${info.accountId}）`)
        sendJson(res, 200, { ok: true, account: info.accountName, ...(expiresAt === undefined ? {} : { expiresAt }) })
      },
    })

    const disposeLogout = ctx.webServer.register({
      kind: 'exact',
      path: TELEAGENT_LOGOUT_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        await store.clear()
        sendJson(res, 200, { ok: true })
      },
    })

    // 积分余额 + 签到状态（一次拉齐，卡片/徽标共用）
    const disposeWallet = ctx.webServer.register({
      kind: 'exact',
      path: TELEAGENT_WALLET_PATH,
      handler: async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
        const credential = await store.load()
        if (credential === undefined) {
          sendJson(res, 400, { ok: false, error: '尚未登录 TeleAgent' })
          return
        }
        try {
          const [balance, checkin] = await Promise.all([
            fetchBalance(credential),
            fetchCheckinStatus(credential).catch(() => undefined),
          ])
          if (balance === undefined) throw new Error('积分余额读取失败')
          sendJson(res, 200, { ok: true, balance, ...(checkin === undefined ? {} : { checkin }) })
        } catch (err) {
          sendJson(res, 502, { ok: false, error: String((err as Error)?.message ?? err) })
        }
      },
    })

    // 领取每日签到积分
    const disposeClaim = ctx.webServer.register({
      kind: 'exact',
      path: TELEAGENT_CLAIM_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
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
      },
    })

    // 模型启停（卡片上的开关）
    const disposeOptions = ctx.webServer.register({
      kind: 'exact',
      path: `${TELEAGENT_STATUS_PATH}/options`,
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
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
      },
    })

    return () => {
      disposeStatus()
      disposeLogin()
      disposeLogout()
      disposeWallet()
      disposeClaim()
      disposeOptions()
    }
  }, 'dsh-teleagent-connect: web routes')
}
