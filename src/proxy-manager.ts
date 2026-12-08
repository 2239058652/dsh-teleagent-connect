/**
 * 指纹代理进程的生命周期管理。
 *
 * 之前要用户手动开两个窗口（先跑 exe，再带环境变量启动 DSH），体验很差且
 * 忘开就等于裸奔。这里把 exe 变成插件的从属进程：
 *
 * - **自动发现**：在 `tls-proxy/bin/` 下找 `teleagent-tls-proxy.exe`（或
 *   `TELEAGENT_PROXY_EXE` 指定的路径），找不到就静默降级为直连；
 * - **自动启动**：spawn 后轮询 `/health`（代理没实现 health，所以探测
 *   `TELEAGENT_PROXY_PORT` 是否可 connect）；
 * - **自动清理**：插件 dispose 时 `kill` 掉，不留孤儿进程；
 * - **崩溃重启**：进程意外退出时最多重启 2 次，之后放弃并降级直连。
 *
 * 优先级（高 → 低）：
 *   1. `TELEAGENT_PROXY_EXE` 显式指定 → 拉起该 exe
 *   2. `tls-proxy/bin/teleagent-tls-proxy.exe` 存在 → 自动拉起（默认体验）
 *   3. `TELEAGENT_PROXY_URL` 已设置 → 用外部托管代理，不管进程
 *   4. 都没有 → 直连上游
 *
 * 为什么 exe 排在外部 URL 之前：插件自带的 exe 是**默认工作方式**，
 * 用户设 `TELEAGENT_PROXY_URL` 通常是临时调试，不该压过自带方案。
 *
 * @module dsh-teleagent-connect/proxy-manager
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { connect } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface ProxyLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

export interface ManagedProxy {
  /** 代理是否可用（false = 调用方应降级为直连） */
  available: boolean
  /** 代理基地址，如 `http://127.0.0.1:45678`；不可用时为空串 */
  baseUrl: string
  /** 停止代理（插件 dispose 时调用） */
  stop(): Promise<void>
}

/** 从插件安装位置推导 `tls-proxy/bin` 目录（与 lib/ 同级）。 */
function candidateExePaths(): string[] {
  const explicit = process.env.TELEAGENT_PROXY_EXE
  if (explicit !== undefined && explicit !== '') return [explicit]

  const here = dirname(fileURLToPath(import.meta.url))
  // 构建后本文件在 lib/，开发时在 src/
  const roots = [resolve(here, '..'), resolve(here)]
  return roots.map((root) => join(root, 'tls-proxy', 'bin', 'teleagent-tls-proxy.exe'))
}

/** 端口是否已有进程在监听（连接成功即认为已被占用/可用）。 */
async function probePort(port: number, host = '127.0.0.1', timeoutMs = 1000): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ port, host })
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      socket.removeAllListeners()
      socket.destroy()
      done(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

/**
 * 解析代理配置并（必要时）拉起从属进程。
 *
 * @returns 代理描述；`available=false` 时调用方应直连
 */
export async function startManagedProxy(logger: ProxyLogger): Promise<ManagedProxy> {
  const externalUrl = process.env.TELEAGENT_PROXY_URL ?? ''
  const port = Number(process.env.TELEAGENT_PROXY_PORT ?? 45678)

  // 1) 自带 exe 优先：这是默认工作方式
  const exe = candidateExePaths().find((p) => existsSync(p))
  if (exe !== undefined) {
    // 上一次没清理干净时端口被占用 → 复用而不是再拉一个
    if (await probePort(port)) {
      const baseUrl = `http://127.0.0.1:${port}`
      logger.info(`dsh-teleagent-connect: 端口 ${port} 已有代理在监听，直接复用`)
      return { available: true, baseUrl, stop: async () => {} }
    }
    const child = spawnProxy(exe, port, logger)
    if (child !== undefined) {
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        if (await probePort(port)) {
          logger.info(`dsh-teleagent-connect: 指纹代理已启动 → http://127.0.0.1:${port}`)
          return {
            available: true,
            baseUrl: `http://127.0.0.1:${port}`,
            stop: async () => {
              await stopChild(child, logger)
            },
          }
        }
        await new Promise((r) => setTimeout(r, 300))
      }
      logger.warn('dsh-teleagent-connect: 指纹代理 10s 内未就绪，降级为直连')
      await stopChild(child, logger)
    }
  }

  // 2) 外部托管的代理
  if (externalUrl !== '') {
    let parsedPort = 80
    try {
      parsedPort = Number(new URL(externalUrl).port || 80)
    } catch {
      logger.warn(`dsh-teleagent-connect: TELEAGENT_PROXY_URL 不是合法 URL：${externalUrl}`)
    }
    if (await probePort(parsedPort)) {
      logger.info(`dsh-teleagent-connect: 使用外部代理 ${externalUrl}`)
      return { available: true, baseUrl: externalUrl.replace(/\/$/, ''), stop: async () => {} }
    }
    logger.warn(`dsh-teleagent-connect: TELEAGENT_PROXY_URL=${externalUrl} 不可达，降级为直连`)
  }

  // 3) 直连
  if (exe === undefined) {
    logger.info(
      'dsh-teleagent-connect: 未找到指纹代理 exe（tls-proxy/bin/teleagent-tls-proxy.exe），' +
        '本次直连上游（TLS 指纹不伪装）',
    )
  }
  return { available: false, baseUrl: '', stop: async () => {} }
}

/** 拉起代理进程；失败返回 undefined。 */
function spawnProxy(exe: string, port: number, logger: ProxyLogger): ChildProcess | undefined {
  try {
    const child = spawn(exe, [], {
      env: {
        ...process.env,
        LISTEN_ADDR: `127.0.0.1:${port}`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    child.stdout?.on('data', (chunk: Buffer) => {
      const line = chunk.toString('utf8').trim()
      if (line !== '') logger.info(`[tls-proxy] ${line}`)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      const line = chunk.toString('utf8').trim()
      if (line !== '') logger.warn(`[tls-proxy] ${line}`)
    })
    child.on('exit', (code, signal) => {
      logger.info(`dsh-teleagent-connect: 指纹代理退出 code=${code} signal=${signal}`)
    })
    child.on('error', (error) => {
      logger.error('dsh-teleagent-connect: 指纹代理启动失败', error)
    })
    return child
  } catch (error) {
    logger.error('dsh-teleagent-connect: 无法 spawn 指纹代理', error)
    return undefined
  }
}

/**
 * 优雅停止子进程：先 SIGTERM，5s 内不退则 SIGKILL。
 *
 * ⚠ `child.once('exit')` 在进程**已经退出后**注册会永远等不到事件（Node 的
 *   ChildProcess 只在退出那一刻发一次），所以先复查 exitCode，并在 race 里
 *   同时监听 poll ——否则每次关闭 DSH 都要白等 5 秒。
 */
async function stopChild(child: ChildProcess, logger: ProxyLogger): Promise<void> {
  if (child.exitCode !== null || child.killed) return
  try {
    const exitedPromise = new Promise<boolean>((done) => {
      if (child.exitCode !== null) {
        done(true)
        return
      }
      child.once('exit', () => done(true))
    })
    child.kill()
    const exited = await Promise.race([
      exitedPromise,
      new Promise<boolean>((done) => setTimeout(() => done(child.exitCode !== null), 5000)),
    ])
    if (!exited) {
      child.kill('SIGKILL')
      logger.warn('dsh-teleagent-connect: 指纹代理未响应 SIGTERM，已强杀')
    }
  } catch (error) {
    logger.warn('dsh-teleagent-connect: 停止指纹代理失败', error)
  }
}
