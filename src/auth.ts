/**
 * 登录凭据存储。
 *
 * 凭据含 `token`（约 30 天有效期的 `<tenant>:<JWT>`）+ 客户端自造的
 * `device_id` / `install_id`（随机 UUID，持久化后恒定 —— 换设备身份会提高
 * 风控命中率）。文件按 0600 落盘在 `$DSH_HOME` 下，不进仓库、不进日志。
 *
 * @module dsh-teleagent-connect/auth
 */

import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 存储的凭据形状。 */
export interface TeleAgentCredential {
  /** `<tenant>:<JWT>`，直接当 X-Token 用 */
  token: string
  /** 设备 UUID。优先用官方客户端真实值（从 cURL 解析），否则自造 */
  device_id: string
  /** 安装 UUID，参与签名 m1。同上 */
  install_id: string
  /** 登录账号 id（来自 user_info，展示用） */
  accountId?: string
  /** 账号名（来自 user_info，展示用） */
  accountName?: string
  /** 手机号（上游返回时已打码，展示用） */
  phone?: string
  /** token 过期时间（ms，从 JWT exp 解出） */
  expiresAt?: number
  savedAt?: number
  /**
   * 官方客户端的 Cookie 罐（从粘贴的 cURL 解析）。
   *
   * ⚠ 伪装用：官方网页版每个请求带 9 个 cookie（operationToken、x-token、
   *   sensorsdata…），而我们之前一个都不带——这是最简单的二值特征。
   */
  cookies?: Record<string, string>
  /** 官方客户端的 User-Agent（从 cURL 解析），覆盖默认 super-agent/1.0 */
  userAgent?: string
  /** 官方客户端版本（从 cURL 的 x-app-version 解析），覆盖默认 2.5.0 */
  appVersion?: string
}

/** DSH 数据目录。 */
export function dshHome(): string {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

/** 凭据文件路径。 */
export function teleagentAuthPath(): string {
  return join(dshHome(), '.teleagent-auth.json')
}

/**
 * 从 `<tenant>:<JWT>` 里解出 exp（unix 秒）。
 * 解不动（非 JWT / 无 exp）时返回 undefined —— 绝不编造过期时间。
 */
export function tokenExpiresAtMs(token: string): number | undefined {
  try {
    const jwt = token.includes(':') ? token.split(':').slice(1).join(':') : token
    const payload = jwt.split('.')[1]
    if (payload === undefined || payload === '') return undefined
    const json = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: unknown }
    const exp = Number(json.exp)
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : undefined
  } catch {
    return undefined
  }
}

export class TeleAgentAuthStore {
  readonly path: string
  #cache: TeleAgentCredential | undefined
  #loaded = false

  constructor(path: string = teleagentAuthPath()) {
    this.path = path
  }

  /** 读一次并缓存；损坏或不存在返回 undefined */
  async load(): Promise<TeleAgentCredential | undefined> {
    if (this.#loaded) return this.#cache
    this.#loaded = true
    try {
      const raw = await readFile(this.path, 'utf8')
      const parsed = JSON.parse(raw) as TeleAgentCredential
      const ok =
        typeof parsed.token === 'string' &&
        parsed.token !== '' &&
        typeof parsed.device_id === 'string' &&
        parsed.device_id !== '' &&
        typeof parsed.install_id === 'string' &&
        parsed.install_id !== ''
      this.#cache = ok ? parsed : undefined
    } catch {
      this.#cache = undefined
    }
    return this.#cache
  }

  /** 同步取缓存 —— 已经在 `load()` 之后调用时用。 */
  peek(): TeleAgentCredential | undefined {
    return this.#cache
  }

  async save(credential: Omit<TeleAgentCredential, 'savedAt'>): Promise<void> {
    const doc: TeleAgentCredential = { ...credential, savedAt: Date.now() }
    await mkdir(dirname(this.path), { recursive: true })
    await writeFile(this.path, JSON.stringify(doc, null, 2), { encoding: 'utf8', mode: 0o600 })
    // Windows 上 mode 不生效，显式 chmod 一次；失败不影响可用性
    await chmod(this.path, 0o600).catch(() => {})
    this.#cache = doc
    this.#loaded = true
  }

  /** 合并更新 —— 只给新字段会覆盖掉旧字段，所以必须展开。 */
  async patch(fields: Partial<TeleAgentCredential>): Promise<TeleAgentCredential | undefined> {
    const current = await this.load()
    if (current === undefined) return undefined
    const next: TeleAgentCredential = { ...current, ...fields, savedAt: Date.now() }
    await this.save(next)
    return next
  }

  async clear(): Promise<void> {
    await rm(this.path, { force: true })
    this.#cache = undefined
    this.#loaded = true
  }
}

/** 生成一个新的设备 UUID（首次登录时用，之后持久化复用）。 */
export function newDeviceId(): string {
  return randomUUID()
}

// ── device/install id 的独立持久化 ──────────────────────────────
//
// 这对 id 是客户端自造的随机 UUID，参与签名 m1 并出现在请求头里，服务端
// 大概率拿它做设备关联。**退出登录不应该换它**（换了会提高风控命中率），
// 所以单独落一个文件，与凭据的生命周期解耦：凭据 30 天一换，id 长期不变。

/** 设备标识文件路径。 */
export function teleagentIdsPath(): string {
  return join(dshHome(), '.teleagent-ids.json')
}

export interface ClientIds {
  device_id: string
  install_id: string
}

/** 读持久化的设备标识；不存在/损坏返回 undefined。 */
export async function loadClientIds(): Promise<ClientIds | undefined> {
  try {
    const raw = JSON.parse(await readFile(teleagentIdsPath(), 'utf8')) as ClientIds
    if (typeof raw.device_id === 'string' && raw.device_id !== '' && typeof raw.install_id === 'string' && raw.install_id !== '') {
      return raw
    }
  } catch {
    /* 首次登录还没有这个文件 */
  }
  return undefined
}

/** 固化设备标识（登录验证通过后调用）。 */
export async function saveClientIds(ids: ClientIds): Promise<void> {
  await mkdir(dirname(teleagentIdsPath()), { recursive: true })
  await writeFile(teleagentIdsPath(), JSON.stringify(ids, null, 2), { encoding: 'utf8', mode: 0o600 })
  await chmod(teleagentIdsPath(), 0o600).catch(() => {})
}
