/**
 * `teleagent` pi-ai provider。
 *
 * 结构同 dsh-marvis-connect：loopback adapter，shim 负责签名与转发，
 * 这里只描述模型并指向 shim 的 OpenAI 兼容端点。
 *
 * TeleAgent 上游是原生 OpenAI 形状（messages / tools / text / reasoning_content），
 * 所以用 `openai-completions`。模型没有客户端可控的推理挡位 —— DeepSeek 系模型
 * 会原生返回 `reasoning_content` 思维链（pi-ai 直接显示），但挡位不可调。
 *
 * @module dsh-teleagent-connect/adapter
 */

import { createProvider } from '@earendil-works/pi-ai'
import type { Api, Model, Provider } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { resolveImageAttachmentAccess, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { allModels, modelById, type TeleAgentModel } from './catalog.ts'
import type { TeleAgentShim } from './shim.ts'
import { STREAM_IDLE_TIMEOUT_MS } from './shim.ts'

/** Provider route this bundle owns */
export const TELEAGENT_PROVIDER = 'teleagent'

/** 按积分倍率计费，无法折算成美元单价，成本记 0 */
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const

const INERT_AUTH = {
  credentials: {
    async read() {
      return undefined
    },
    async list() {
      return []
    },
    async modify() {
      throw new Error('dsh-teleagent-connect: no pi-ai credential lifecycle')
    },
    async delete() {},
  },
  authContext: {
    async env() {
      return undefined
    },
    async fileExists() {
      return false
    },
  },
}

function toPiModel(model: TeleAgentModel, baseUrl: string): Model<Api> {
  return {
    id: model.id,
    name: model.name,
    api: 'openai-completions',
    provider: TELEAGENT_PROVIDER,
    baseUrl,
    input: model.supportsImages ? (['text', 'image'] as const) : (['text'] as const),
    reasoning: false,
    cost: NO_COST,
    // 上游认 system；OpenAI 新规范的 developer 角色没验证过，先关掉
    compat: { supportsDeveloperRole: false },
    ...(model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
    ...(model.maxTokens > 0 ? { maxTokens: model.maxTokens } : {}),
  } as unknown as Model<Api>
}

export interface TeleAgentAdapterOptions {
  shim: TeleAgentShim
  /**
   * 从选择器里隐藏的模型 id。
   *
   * 匹配的是静态表里的 `id`（与 DSH 侧 model id 一致）。
   */
  disabledModels: () => readonly string[]
  /**
   * 解析 DSH 的 durable attachment 服务。
   *
   * 不传这个，pi-ai 会走 `textOnlyContext` 分支，一遇到图片就直接抛
   * `pi-ai image input requires the durable attachment service` —— 请求根本到不了 shim。
   */
  resolveAttachments?: () => AttachmentStore | undefined
}

export interface TeleAgentAdapter {
  adapter: PiAiAdapter
  invalidate: () => void
}

export function createTeleAgentAdapter(options: TeleAgentAdapterOptions): TeleAgentAdapter {
  const { shim, disabledModels, resolveAttachments } = options

  const buildModels = (): Model<Api>[] => {
    // 官方 openai SDK 会在 baseURL 后拼 /chat/completions，所以这里带到 /v1
    const baseUrl = `${shim.baseUrl()}/v1`
    const blocked = new Set(disabledModels())
    return allModels()
      .filter((model) => !blocked.has(model.id))
      .map((model) => toPiModel(model, baseUrl))
  }

  const base = createProvider({
    id: TELEAGENT_PROVIDER,
    name: 'TeleAgent',
    auth: {
      apiKey: {
        name: 'TeleAgent shim token',
        async resolve({ credential }) {
          const apiKey = credential?.key
          return apiKey === undefined || apiKey.length === 0
            ? undefined
            : { auth: { apiKey }, source: 'TeleAgent' }
        },
      },
    },
    models: buildModels(),
    api: openAICompletionsApi(),
  })

  const provider: Provider = { ...base, getModels: () => buildModels() }

  const profileFields = {
    provider: TELEAGENT_PROVIDER,
    displayName: 'TeleAgent',
    streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    retryPolicy: resolveRetryPolicy(undefined, 'dsh-teleagent-connect retryPolicy'),
    configuredMaxTokens: new Map(),
    modelErrors: new Map<string, string>(),
    maxRequestImageBytes: 20_971_520,
    requestImagePixelBudget: 4_194_304,
    requestImageMaxBytes: 1_048_576,
    // 手搓 resolved profile、不走宿主 resolveProfiles()：0.2.3 起读的新名字与
    // 预算除数都要自己写。缺 `requestImageBudgetCount` 会让单图上限算成 NaN，
    // 带图请求在附件层抛 `Image request maxImageBytes must be a positive integer.`。
    maxImageBytes: 1_048_576,
    requestImageBudgetCount: 4,
    piProvider: provider,
  }

  const buildProfile = (): ResolvedPiAiProviderProfile =>
    ({
      ...profileFields,
      piProvider: { ...provider, models: buildModels() },
    }) as unknown as ResolvedPiAiProviderProfile

  let profiles = new Map<string, ResolvedPiAiProviderProfile>([[TELEAGENT_PROVIDER, buildProfile()]])

  const adapter = new PiAiAdapter({
    profiles: () => profiles,
    auth: INERT_AUTH,
    resolveApiKey: async () => shim.token(),
    ...(resolveAttachments === undefined ? {} : { resolveAttachments }),
    // 第二个参数是「把宿主绝对路径映射进工具执行世界」的函数。我们不上报
    // 文件路径给模型（只内联 base64），所以恒等映射即可。
    resolveImageAccess: (attachments: AttachmentStore, ref: unknown) =>
      resolveImageAttachmentAccess(attachments, (p: string) => p, ref as never),
  })

  return {
    adapter,
    invalidate: () => {
      profiles = new Map<string, ResolvedPiAiProviderProfile>([[TELEAGENT_PROVIDER, buildProfile()]])
    },
  }
}

/** 供卡片/路由使用的模型视图（id → 静态表）。 */
export { modelById }
