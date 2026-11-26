/**
 * 浏览器半身。
 *
 * 两处挂载：
 * - `plugins.bundle.config`：插件页里的 TeleAgent 设置卡片（粘贴 token 登录 +
 *   积分 + 模型开关），key 用包名；
 * - `conversation.input.right`：输入框右侧的 TeleAgent 徽标，只在当前模型走
 *   `teleagent` 路由时出现，点开显示账号、积分余额与当前模型。
 *
 * 卡片同时对外导出，供 `dsh-connect-hub` 通过 `dsh.client.external` 复用，
 * 这样 hub 的 tab 和本插件自己的卡片是同一个实现。
 *
 * @module dsh-teleagent-connect/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-settings-plugins/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { TeleAgentCard } from './TeleAgentCard.tsx'
import { TeleAgentComposerBadge } from './TeleAgentComposerBadge.tsx'
import type { ModelSelectionStore } from './TeleAgentComposerBadge.tsx'

/** 卡片对外导出：`dsh-connect-hub` 通过 `dsh.client.external` + `require` 复用它 */
export { TeleAgentCard } from './TeleAgentCard.tsx'

/** 面板图标对外导出：dsh-connect-hub 的 tab 栏复用。 */
export { TELEAGENT_ICON_DATA_URI } from './teleagent-icon.ts'
export type { ModelSelectionStore }

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'plugins.bundle.config': {
      kind: 'keyed'
      scope: 'root'
      owner: { children?: never }
    }
  }
}

export const name = 'dsh-teleagent-connect-client'
export const inject = ['slots']

/**
 * 只用到 slots 的两个方法。写成结构化契约，宿主换实现时这里不必跟着改类型。
 */
interface SlotApi {
  inject: (slot: string, callback: () => unknown) => void
  register: (options: Record<string, unknown>, component: unknown) => () => void
}

interface ClientScope {
  slots: SlotApi
  inject: (services: string[], callback: (scope: ClientScope & { modelDirectories?: unknown }) => unknown) => void
}

interface ModelDirectories {
  directoryFor: (sessionId: string) => { store: ModelSelectionStore }
}

export function apply(ctx: ClientContext): void {
  const scope = ctx as unknown as ClientScope

  try {
    scope.slots.inject('plugins.bundle.config', () =>
      scope.slots.register(
        {
          name: 'plugins.bundle.config',
          key: 'dsh-teleagent-connect',
        },
        () => <TeleAgentCard />,
      ),
    )
  } catch (error: unknown) {
    console.error('[dsh-teleagent-connect] client card failed to load:', error)
  }

  try {
    // 只在选中本插件的模型时才显示：徽标自己读模型选择目录，切走就隐藏。
    scope.inject(['slots', 'modelDirectories'], (inner) => {
      const directories = inner.modelDirectories as ModelDirectories | undefined
      inner.slots.inject('conversation.input.right', () =>
        inner.slots.register(
          {
            name: 'conversation.input.right',
            id: 'dsh-teleagent-connect:status',
            order: 110,
            inject: () => ({
              ...(directories === undefined
                ? {}
                : { directoryFor: (sessionId: string) => directories.directoryFor(sessionId).store }),
            }),
          },
          TeleAgentComposerBadge,
        ),
      )
    })
  } catch (error: unknown) {
    console.error('[dsh-teleagent-connect] composer badge failed to load:', error)
  }
}
