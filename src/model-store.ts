/**
 * 模型禁用清单的落盘文件。
 *
 * **不放进 DSH 的 settings 文档**：那份文档的生命周期不由插件控制（marvis 插件
 * 实测 cordis.patch.yml 被整体重写过一次，整条 entry 连同配置一起消失）。
 *
 * 语义：**空数组 = 全部启用**。
 *
 * @module dsh-teleagent-connect/model-store
 */

import { readFileSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { dshHome } from './auth.ts'

/** 磁盘上的形状；`version` 留作以后改结构时的门。 */
interface StoreFile {
  version: number
  disabledModels: string[]
}

/** 模型禁用清单文件。 */
export function teleagentModelsPath(): string {
  return join(dshHome(), '.teleagent-models.json')
}

/** 原子写一个 JSON 文件（0600）。 */
async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const body = JSON.stringify(value, null, 2)
  // tmp 名必须唯一：连点开关会并发落库，共用一个 tmp 时先完成的 rename
  // 会把 tmp 挪走，后一个 chmod 就 ENOENT。
  const tmp = `${path}.${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`
  try {
    await writeFile(tmp, body, { mode: 0o600 })
    await chmod(tmp, 0o600).catch(() => {})
    await rename(tmp, path)
  } catch {
    await unlink(tmp).catch(() => {})
    await writeFile(path, body, { mode: 0o600 })
  }
}

/** 去掉非字符串与空串，并按首次出现顺序去重。 */
function sanitize(ids: unknown): string[] {
  if (!Array.isArray(ids)) return []
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && id !== ''))]
}

/**
 * 模型禁用清单（黑名单）。
 *
 * `blocked()` 必须同步返回：adapter 每次出网前同步过滤。
 */
export class TeleAgentModelStore {
  private readonly path: string
  private cached: string[] = []
  private loaded = false
  private writeChain: Promise<void> = Promise.resolve()

  constructor(path: string = teleagentModelsPath()) {
    this.path = path
  }

  /** 读一次盘填进内存。 */
  async load(): Promise<string[]> {
    if (this.loaded) return this.cached
    let next: string[]
    try {
      const raw = JSON.parse(await readFile(this.path, 'utf8')) as Partial<StoreFile>
      next = sanitize(raw.disabledModels)
    } catch {
      // 文件不存在 / 坏掉：当作「全部启用」。读失败就把用户模型全禁掉，
      // 比「全部启用」危险得多。
      next = []
    }
    if (!this.loaded) {
      this.cached = next
      this.loaded = true
    }
    return this.cached
  }

  /** 同步版 {@link load}。必须在 `apply()` 里就调用（理由同 marvis 插件）。 */
  loadSync(): string[] {
    if (this.loaded) return this.cached
    let next: string[]
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<StoreFile>
      next = sanitize(raw.disabledModels)
    } catch {
      next = []
    }
    this.cached = next
    this.loaded = true
    return this.cached
  }

  /** 内存里的当前禁用清单（同步）。 */
  blocked(): readonly string[] {
    return this.cached
  }

  /** 写清单：先更新内存，再落盘。 */
  async save(ids: readonly string[]): Promise<void> {
    const next = sanitize(ids)
    this.cached = next
    this.loaded = true
    const body: StoreFile = { version: 1, disabledModels: next }
    const run = this.writeChain.then(
      () => writeJsonAtomic(this.path, body),
      () => writeJsonAtomic(this.path, body),
    )
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    )
    await run
  }
}
