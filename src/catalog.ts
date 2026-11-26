/**
 * 模型目录视图。
 *
 * 表本体在 constants.ts（含出处注释）；这里提供 web.ts / 客户端卡片用的视图转换。
 *
 * @module dsh-teleagent-connect/catalog
 */

import { allModels, modelById, type TeleAgentModel } from './constants.ts'

export { allModels, modelById }
export type { TeleAgentModel }

/** 卡片/状态路由里的模型视图。 */
export function modelView(model: TeleAgentModel, disabled: boolean) {
  return {
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    supportsImages: model.supportsImages,
    creditsRate: model.creditsRate,
    disabled,
  }
}
