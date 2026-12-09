/**
 * 把天翼 AI 星辰超级智能体（TeleAgent）的模型接进 DeepSeek Harness。
 *
 * ## 为什么这条链路是「纯 API」
 *
 * TeleAgent 云网关（`/superCowork/sapi/api/v1/chat/completions`）是标准 OpenAI
 * 协议：`messages` / `system` / `tools` / `tool_calls` / `usage` /
 * `reasoning_content` 全部由客户端提供。官方客户端的人格串在 `messages[0]`、
 * **由客户端发送**，服务端不注入任何系统提示词（2026-11-26 实测：两条短消息
 * `prompt_tokens=39`，模型思维链只引用了客户端发的 system）。所以 shim 不做
 * 任何归一化/改写，DSH 的 system 提示词与工具原样透传。
 *
 * ## 本地 shim 的唯一职责
 *
 * 签名。每个请求都要对**请求体原字节**算两轮 HMAC-SHA256（密钥是登录 JWT 的
 * 第 3 段），没法用静态 headers 的 provider 路由表达，必须逐请求介入：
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
 * 登录：粘贴 X-Token（约 30 天有效），设置卡片里完成；device/install id
 * 首次登录时生成并持久化（换设备身份会提高风控命中率）。
 *
 * @module dsh-teleagent-connect
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SignCredential } from './sign.ts'
import { setProxyBaseUrl } from './sign.ts'
import { startManagedProxy } from './proxy-manager.ts'
import { TeleAgentAuthStore } from './auth.ts'
import { TeleAgentModelStore, teleagentModelsPath } from './model-store.ts'
import { registerTeleAgentRoutes } from './web.ts'
import { createTeleAgentAdapter, TELEAGENT_PROVIDER, type TeleAgentAdapter } from './adapter.ts'
import { createTeleAgentShim } from './shim.ts'

/** Stable Cordis plugin name (matched by cordis.patch.yml) */
export const name = 'llm-teleagent'

/** The llm service is required before the provider can register. */
export const inject = ['llm']

/** provider 路由名（与 adapter.ts 保持一致）。 */
export { TELEAGENT_PROVIDER }
export { dshHome } from './auth.ts'
export type { TeleAgentCredential } from './auth.ts'

export function apply(ctx: Context, _config: Record<string, never> = {}): void {
  // 初始化是异步的，而 apply() 同步返回。插件在这段时间里被注销时，
  // 续体里的 ctx.effect / registerAdapter 会落到已销毁的 fiber 上。
  let disposed = false
  ctx.effect(() => () => {
    disposed = true
  })

  const store = new TeleAgentAuthStore()

  /**
   * 模型禁用清单（插件自己的文件，不进 settings —— 理由见 model-store.ts）。
   *
   * 同步读盘必须在 apply() 里完成：卡片路由已经注册、但 shim 可能还没 ready，
   * 这中间点一下开关会用空清单覆盖掉磁盘上已有的禁用清单（marvis 插件实测丢过）。
   */
  const modelStore = new TeleAgentModelStore(teleagentModelsPath())
  modelStore.loadSync()

  /** shim 的签名头需要 `token / device_id / install_id` + 伪装材料（cookie/UA/版本）。 */
  const credentials = async (): Promise<SignCredential | undefined> => {
    const credential = await store.load()
    if (credential === undefined) return undefined
    return {
      token: credential.token,
      device_id: credential.device_id,
      install_id: credential.install_id,
      ...(credential.cookies === undefined ? {} : { cookies: credential.cookies }),
      ...(credential.userAgent === undefined ? {} : { userAgent: credential.userAgent }),
      ...(credential.appVersion === undefined ? {} : { appVersion: credential.appVersion }),
    }
  }

  // 启动时先读一次登录态，避免第一个请求等磁盘
  void store.load().catch(() => undefined)

  void (async () => {
    let teleagent: TeleAgentAdapter | undefined

    // ── 指纹代理：启动期只做无副作用的准备，真正拉起推迟到首次请求 ──────
    // `startManagedProxy` 已经不再 spawn exe（它常驻占 165 MB，多数时候用不到）。
    // 它只在两种「启动期就已就绪」的情况下返回 available=true：
    //   1. 端口上已有代理在监听（复用别人的，不 spawn、也不归我们清理）；
    //   2. 没有自带 exe 但 TELEAGENT_PROXY_URL 指向的外部代理此刻可达。
    // 这两种要立刻注入地址；懒加载那条路由 `ensure()` 成功时自己注入。
    const proxy = await startManagedProxy(ctx.logger)
    if (proxy.available) setProxyBaseUrl(proxy.baseUrl)
    // stop 无条件挂上：从未拉起时它是 no-op，只杀插件自己拉起的子进程
    ctx.effect(() => () => {
      void proxy.stop().catch(() => {})
    })

    const shim = createTeleAgentShim({
      credentials,
      logger: ctx.logger,
      // 懒加载入口：shim 的两处出网（视觉桥 + 主请求）都会先等它
      ensureProxy: () => proxy.ensure(),
    })
    ctx.effect(() => () => {
      void shim.close().catch(() => {})
    })

    try {
      await shim.ready
    } catch (error) {
      ctx.logger.error('dsh-teleagent-connect: shim 启动失败，provider 未注册', error)
      // 清理已拉起的外部进程，避免留下孤儿
      await proxy.stop().catch(() => {})
      return
    }
    if (disposed) {
      await proxy.stop().catch(() => {})
      return
    }

    // ── 模型禁用清单的写入口 ──────────────────────────────────────
    let reapply: (() => void) | undefined
    const settings = {
      blockedIds: (): readonly string[] => modelStore.blocked(),
      setBlocked: async (ids: string[]): Promise<void> => {
        // 先落盘，成功后再重建 provider：写失败时界面不能显示「已禁用」。
        await modelStore.save(ids)
        announceModels()
      },
    }

    /**
     * 目录变了之后必须做的一件事。
     *
     * `invalidate()` 只重建 adapter 内部的 profiles，**不会**通知前端；前端模型
     * 选择器监听 `llm/models-updated(provider)`，收到才重新拉 `listModels()`。
     */
    const announceModels = (): void => {
      reapply?.()
      ctx.events.emit('llm/models-updated', TELEAGENT_PROVIDER)
    }

    // ── provider ────────────────────────────────────────────────
    teleagent = createTeleAgentAdapter({
      shim,
      disabledModels: () => modelStore.blocked(),
      // 不传这个，pi-ai 遇到图片会在出网前直接抛
      // `pi-ai image input requires the durable attachment service`
      resolveAttachments: () => ctx.get('attachments'),
    })
    reapply = () => teleagent?.invalidate()

    const releaseAdapter = ctx.llm.registerAdapter([TELEAGENT_PROVIDER], teleagent.adapter)
    ctx.llm.registerConfigurableProviders([
      {
        provider: TELEAGENT_PROVIDER,
        displayName: 'TeleAgent',
        settingsNs: 'teleagent',
        settingsPath: [],
        declared: false,
      },
    ])

    ctx.effect(() => () => {
      releaseAdapter()
    })

    // ── 同源路由（设置卡片）──────────────────────────────────────
    // 传入 probe 而不是快照：代理是按需拉起的，状态会随「是否已用模型 / 是否崩过」
    // 变化，用启动快照卡片会一直停在初始值上看不出真相。
    ctx.inject(['webServer'], (webCtx) => {
      registerTeleAgentRoutes(webCtx, {
        store,
        settings,
        logger: webCtx.logger,
        proxyState: () => proxy.probe(),
        // 卡片上的「立即拉起」：懒加载的唯一手动入口
        startProxy: () => proxy.ensure(),
      })
    })

    ctx.logger.info(
      `dsh-teleagent-connect: shim 已启动 ${shim.baseUrl()}（未登录时请到设置 → 插件 → TeleAgent 粘贴 token）`,
    )
  })().catch((error: unknown) => {
    ctx.logger.error('dsh-teleagent-connect: 初始化失败', error)
  })
}
