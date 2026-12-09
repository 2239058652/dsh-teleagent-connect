/**
 * 指纹代理进程的生命周期管理。
 *
 * 之前要用户手动开两个窗口（先跑 exe，再带环境变量启动 DSH），体验很差且
 * 忘开就等于裸奔。这里把 exe 变成插件的**按需**从属进程：
 *
 * - **自动发现**：在 `tls-proxy/bin/` 下找 `teleagent-tls-proxy.exe`（或
 *   `TELEAGENT_PROXY_EXE` 指定的路径），找不到就不启用代理；
 * - **懒加载**：`startManagedProxy()` 在 DSH 启动时**不** spawn，只做无副作用的
 *   准备（探一次端口上是否已有人监听、保存 exe 路径）。真正的 spawn 推迟到
 *   `ensure()` —— 也就是第一次真正要发 TeleAgent 请求的时候（`shim.ts` 的两处
 *   `fetch` 之前，或卡片上的「立即拉起」）。理由：这个 exe 常驻占 165 MB，
 *   而多数时候用户并不用这个插件，启动就拉等于白占；
 * - **自动清理**：插件 dispose 时 `kill` 掉**自己拉起**的进程。复用别人的监听、
 *   以及从未拉起的情况都不碰（别人的进程轮不到我们杀）。
 *
 * ⚠ **没有后台崩溃重启**。进程退出后不会有任何后台轮询去重拉；但 `ensure()`
 *   是请求驱动的，下一次真正要用代理时会再拉起一次，`probe()` 也会如实报
 *   「已退出」，不会假装还活着。
 *
 * ⚠ **也没有回退直连**。代理一旦被注入 `sign.ts`（`available === true` 时
 *   `index.ts` 注入，或 `ensure()` 成功后自己注入），`proxyBaseUrl` 就没有任何
 *   代码路径会清空；之后代理崩掉，请求会持续发往一个死地址并全部失败。
 *   `detail` 文案正是按这个事实写的，不要改回「降级为直连」的说法 —— 那与真实
 *   出口相反。懒加载失败时同理：请求**直接报错**，绝不静默直连（直连会让 TLS
 *   指纹裸露，那正是本插件要避免的）。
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
 * 例外：同时配了 exe 和外部 URL 时，若 `ensure()` 里 exe 拉不起来，仍会退回
 * 探测外部 URL（保持懒加载之前的兜底行为）。
 *
 * @module dsh-teleagent-connect/proxy-manager
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { connect } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { API_BASE, INFER_PATH, SIGN_PATH } from './constants.ts'
import { inferUpstreamUrl, setProxyBaseUrl } from './sign.ts'

export interface ProxyLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

/**
 * 代理状态：一句话结论，不做机器码枚举。
 *
 * `detail` 直接给人看（设置卡片原样显示），客户端不需要再翻译一遍。
 */
export interface ProxyState {
  /** 此刻是否真的可用 */
  available: boolean
  /**
   * 代理基地址；不可用时为空串。
   *
   * ⚠ 这是**给人看**的地址，已脱掉 `user:pass@`。真正注入 `sign.ts` 的地址在
   *   `ManagedProxy.baseUrl` 里（外部代理可能带 basic auth，不能脱敏，否则鉴权失败）。
   */
  baseUrl: string
  /** 中文说明：为什么可用 / 为什么不可用 */
  detail: string
  /**
   * 不可用时的针对性补救建议（可选）。
   *
   * 不同原因该做的事完全不同：exe 没找到要放 exe，外部代理不可达要去起那个
   * 代理 —— 一律显示「把 exe 放进去」会把用户引到错误的方向（放 exe 反而会
   * 改变行为，因为 exe 优先级更高）。缺失时客户端退回通用提示。
   */
  hint?: string
  /**
   * 「可以手动拉起」：懒加载里代理还没起来（或上次拉起失败）时为真，
   * 卡片据此显示「立即拉起」按钮。已经运行/正在启动时为假。
   */
  starter?: boolean
  /**
   * 「未就绪属于懒加载的预期状态」：尚未使用 TeleAgent 模型时就是这样。
   *
   * 客户端据此用中性色而不是错误色 —— 没启动是设计如此，不是故障；把它画成
   * 红色警告会让用户以为插件坏了。启动中也算预期状态。
   */
  lazy?: boolean
}

export interface ManagedProxy {
  /**
   * 启动时代理是否可用（快照；**不要**据此判断调用方该不该降级直连 —— 没有降级路径）
   *
   * 懒加载之后它只表示「启动期就已就绪」：复用已有监听，或外部代理此刻可达。
   * 自带 exe 待命时这里是 `false`，但代理并不因此不可用 —— 那是 `ensure()` 的职责。
   */
  readonly available: boolean
  /**
   * 代理基地址，如 `http://127.0.0.1:45678`；不可用/尚未拉起时为空串。
   *
   * ⚠ 必须是实时读的（getter），不能是构造 `ManagedProxy` 时的快照：懒加载下
   *   地址要到 `ensure()` 成功那一刻才确定，而 `ManagedProxy` 在那之前早就返回了。
   *   做成快照字段会让调用方永远读到空串，从而漏掉注入。
   */
  readonly baseUrl: string
  /** 停止代理（插件 dispose 时调用）；只杀插件自己拉起的子进程 */
  stop(): Promise<void>
  /**
   * 查询**此刻**的真实存活状态。
   *
   * 启动时的 `available` 只是快照：进程可能几小时后崩掉。崩溃后没有任何回退
   * 直连的路径 —— `sign.ts` 的 `proxyBaseUrl` 一旦注入就不会清空，请求会持续
   * 发往死地址并全部失败。用户从日志里看不出来，所以状态必须每次现探并如实显示。
   */
  probe(): Promise<ProxyState>
  /**
   * 确保代理已就绪（懒加载的**唯一** spawn 入口）。
   *
   * - 内部用 in-flight Promise 去重：并发调用共享同一次拉起，只 spawn 一个进程；
   * - 成功后就绪地址已注入 `sign.ts`，调用方可以立刻发请求；
   * - 失败抛错（错误信息可直接给用户看），调用方**必须**把失败如实报出去，
   *   不能吞掉后直连上游 —— 那会让 TLS 指纹裸露。
   */
  ensure(): Promise<void>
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

/** 直连时的推理出口（未注入代理时 `inferUpstreamUrl()` 返回的就是它）。 */
const DIRECT_INFER_URL = API_BASE + INFER_PATH

/** 外部代理不可达时的针对性建议。 */
const EXTERNAL_UNREACHABLE_HINT =
  '确认 TELEAGENT_PROXY_URL 指向的指纹代理已启动、端口可连通；该地址恢复可达后无需重启 DSH。'

/** 拉起后等端口就绪的总时长上限。 */
const START_TIMEOUT_MS = 10_000

/** 就绪轮询间隔（代理没实现 `/health`，只能反复试 connect）。 */
const START_POLL_MS = 300

/** 脱掉 URL 里的 user:pass —— 卡片是给人看的，不能回显凭据。 */
function stripUserinfo(raw: string): string {
  let parsed: URL | undefined
  try {
    parsed = new URL(raw)
  } catch {
    parsed = undefined
  }
  // 解析成功且协议受支持：origin 天然不含 user:pass，也不含 query。
  if (parsed !== undefined && parsed.origin !== 'null') return parsed.origin

  // 到这里要么解析失败，要么协议不受支持 —— 一律走字符串处理。
  //
  // ⚠ 这里不能假设 `@` 前面没有 `/` `?` `#`：口令里带这些字符（`john:p/ss@host`）
  //   时 `new URL()` 会直接抛错，若正则排除它们就永远匹配不到，密码会原样
  //   回显到卡片和 /status 里。所以用贪婪匹配，砍到**最后一个** `@` 之前。
  //   代价是 URL 路径里的 `@`（`/a@b`）会被一起吃掉 —— 但这是错误提示用的
  //   展示串，宁可少显示也不能泄漏口令。
  const stripped = raw.replace(/^.*@/, '').replace(/^\/\//, '')
  // 查询串常放 token/密码（`?token=…`），展示时一并隐去。
  return stripped.replace(/\?.*$/, '')
}

/**
 * 解析代理配置；（懒加载后）**不再**在启动时拉起进程。
 *
 * @returns 代理描述。⚠ `available=false` **不**意味着调用方应降级直连 ——
 *   本插件没有回退直连的路径（见文件头注释）。`index.ts` 只在 `available=true`
 *   时注入地址；懒加载路径由 `ensure()` 成功时自己注入。
 */
export async function startManagedProxy(logger: ProxyLogger): Promise<ManagedProxy> {
  const externalUrl = process.env.TELEAGENT_PROXY_URL ?? ''
  const explicitExe = process.env.TELEAGENT_PROXY_EXE ?? ''
  const port = Number(process.env.TELEAGENT_PROXY_PORT ?? 45678)
  const localBaseUrl = `http://127.0.0.1:${port}`

  /**
   * 走的是哪条路、以及失败时「为什么」。
   *
   * 这些只能在这里记：进程被 stop 掉之后，探测端已经无法还原当初的降级原因。
   */
  let mode: 'local' | 'external' | 'none' = 'none'
  /**
   * 失败原因（按发生顺序累积）。
   *
   * 本地 exe 与外部代理都失败过时两条都留下，否则用户会以为只要修外部 URL 就行。
   */
  const failures: { reason: string; hint?: string }[] = []
  /** 实际注入 sign 的地址 —— 外部代理可能带 basic auth，不能脱敏 */
  let baseUrl = ''
  /**
   * 启动期快照：代理在 DSH 启动那一刻是否**已经**就绪。
   *
   * 只有两种情形为真 —— 复用端口上已有的监听、外部代理此刻可达。自带 exe 走的
   * 是懒加载，启动期一律为假（这正是本改动要的效果：不用就不占 165 MB）。
   */
  let startAvailable = false
  /** 子进程句柄：probe() 靠它判断进程是否还活着；只有插件自己拉起的才会有值 */
  let child: ChildProcess | undefined
  /** 启动期找到的 exe 路径。懒加载要把它存到 `ensure()` 真正 spawn 的时刻 */
  let exePath: string | undefined
  /** 外部 URL 是否已解析过（避免重复解析与重复记录失败原因） */
  let externalParsed = false
  /** 外部 URL 的地址本身是否可用（协议受支持、不含凭据） */
  let externalUsable = false

  // 外部代理的探测目标
  let externalHost = '127.0.0.1'
  let externalPort = 80
  /** 外部代理的展示地址（已脱掉 userinfo）；空串 = 没有可用的外部 URL */
  let externalDisplay = ''
  /**
   * 外部代理地址是否**本身可用、只是暂时没启动**（这类可以在 probe() 里翻身）。
   *
   * 只有「地址合法 + 协议受支持 + 不含凭据 + 端口暂时不通」才置真。
   * 凭据/非法协议/不支持协议都是地址本身的属性，起来也没用，必须让它保持 false ——
   * 否则 probe() 会在端口一通时翻成 available:true，卡片显示绿色对勾而请求全部抛错。
   */
  let externalRecoverable = false

  /** 此刻是否有 `ensure()` 正在拉起代理 —— `probe()` 要能显示「启动中」 */
  let starting = false
  /** 已确认就绪且地址已注入 sign.ts —— `ensure()` 的快速短路标志 */
  let ready = false
  /** 最近一次拉起失败的原因，供 `probe()` 显示「启动失败」 */
  let startFailure: { reason: string; hint?: string } | undefined
  /**
   * in-flight 的拉起动作：并发 `ensure()` 共用同一个 Promise。
   *
   * 这是 AC7 的全部实现 —— 没有它，两个同时到达的请求会各自 spawn 一个 exe，
   * 第二个必然因端口被占而失败。
   */
  let inFlight: Promise<void> | undefined

  const failureText = (): string => failures.map((f) => f.reason).join('；')
  const failureHint = (): string | undefined => {
    // 每条 hint 自带句末标点，直接 join 会拼出「。；」。去掉尾部标点再接。
    const hints = failures
      .map((f) => f.hint)
      .filter((h): h is string => h !== undefined)
      .map((h) => h.replace(/[。；;.\s]+$/, ''))
    return hints.length === 0 ? undefined : hints.join('；')
  }
  const pushFailure = (failure: { reason: string; hint?: string }): void => {
    // 同一条原因可能被启动期与 ensure() 各记一次（例如外部代理两次都不可达），去重
    if (failures.some((f) => f.reason === failure.reason)) return
    failures.push(failure)
  }

  /**
   * 此刻请求**实际**会发往的代理基地址；真直连时返回 undefined。
   *
   * 判断依据只能是 sign.ts 的 `inferUpstreamUrl()`，不能按上面的分支去猜：
   * `proxyBaseUrl` 只在 index.ts 见到 `available === true`（或 `ensure()` 成功后
   * 自己）被注入，全仓没有回退直连的路径。所以「exe 崩了 / 外部代理不可达」时
   * 请求会发往一个死地址并全部失败，而不是直连；照分支猜就会写出与实际出口相反的
   * 「当前直连上游」。
   */
  const activeProxyBaseUrl = (): string | undefined => {
    const actual = inferUpstreamUrl()
    if (actual === DIRECT_INFER_URL) return undefined
    // inferUpstreamUrl() = proxyBaseUrl + SIGN_PATH，据此反推回基地址
    return actual.endsWith(SIGN_PATH) ? actual.slice(0, -SIGN_PATH.length) : actual
  }

  /**
   * 现在点「立即拉起」是否真有可能成功。
   *
   * 不能对所有不可用状态都给这个按钮：exe 根本没找到、或者指到了不存在的路径时
   * 重试多少次都一样（`raiseLocal` 会立刻以同一个原因失败），给个按了没用的按钮
   * 只会让用户反复点。这两种情况该做的是改配置/放文件，hint 已经说了。
   *
   * 同理，exe 存在但 `spawnProxy` 直接抛错（损坏 / 无执行权限）也不给按钮：
   * 那不是「还没启动」，是环境坏了，点一次还是同一个错。
   */
  const canRaise = (): boolean => {
    // 明确配置错误：重试无意义
    if (explicitExe !== '' && !existsSync(explicitExe)) return false
    if (startFailure !== undefined) {
      // 只有「暂时性」失败才值得重试：例如上次 10s 未就绪或进程崩了；
      // 而 spawn 抛错 / exe 不存在属于环境问题，重试必然同样失败。
      return !/spawn 失败|未找到指纹代理程序|协议不受支持|不是合法 URL|带账号密码/.test(startFailure.reason)
    }
    return mode === 'local' || mode === 'external' || externalUrl !== ''
  }

  const degraded = (reason: string, hint?: string): ProxyState => {
    const via = activeProxyBaseUrl()
    return {
      available: false,
      baseUrl: '',
      detail: via === undefined
        // 直连模式：请求能通，但 TLS/H2 指纹是裸的。这句话说明后果，不只是状态 ——
        // 「TLS 指纹不伪装」对多数用户是术语，不知道意味着会被平台识别为第三方程序。
        ? `${reason}，当前直连上游（TLS/H2 指纹不伪装，平台可据此识别为非官方客户端）`
        // 说真话：没有回退直连，这些请求会全部连接失败
        : `${reason}，上游请求仍发往 ${stripUserinfo(via)}，将全部失败（无回退直连）`,
      ...(hint === undefined ? {} : { hint }),
      starter: canRaise(),
    }
  }

  /**
   * 「配了代理但没就绪」的不可用状态：请求会**被拒绝**，而不是直连。
   *
   * 不能复用 `degraded()`：它会说「当前直连上游」，但懒加载失败后 `shim.ts` 根本
   * 不会把请求发出去。文案必须与实际行为一致，否则用户会以为自己只是「没伪装」
   * 而其实一条请求都没通。
   */
  const refused = (reason: string, hint?: string): ProxyState => ({
    available: false,
    baseUrl: '',
    detail: `${reason}；在代理就绪前，模型请求会被直接拒绝（不会直连上游，避免 TLS 指纹裸露）`,
    ...(hint === undefined ? {} : { hint }),
    starter: canRaise(),
  })

  /**
   * 解析并校验外部 `TELEAGENT_PROXY_URL`（不探测端口，无副作用）。
   *
   * @returns 地址本身是否可用（协议受支持、不含凭据）。失败原因只记录一次。
   */
  const loadExternalConfig = (): boolean => {
    if (externalParsed) return externalUsable
    externalParsed = true

    let parsed: URL | undefined
    try {
      parsed = new URL(externalUrl)
    } catch {
      logger.warn(`dsh-teleagent-connect: TELEAGENT_PROXY_URL 不是合法 URL：${stripUserinfo(externalUrl)}`)
      pushFailure({
        reason: 'TELEAGENT_PROXY_URL 不是合法 URL',
        hint: `TELEAGENT_PROXY_URL 需带协议头（http:// 或 https://），当前值：${stripUserinfo(externalUrl)}`,
      })
      return false
    }
    // 漏 scheme（`localhost:45678`）或 `socks5:` 之类：origin 会变成字符串
    // "null"、hostname/port 全空 —— 拿它去探测只会在默认端口上得到一个假结论，
    // 还会把 "null" 原样显示给用户。必须在这里拦下。
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin === 'null') {
      logger.warn(`dsh-teleagent-connect: TELEAGENT_PROXY_URL 协议不受支持（${parsed.protocol}）：${stripUserinfo(externalUrl)}`)
      pushFailure({
        reason: 'TELEAGENT_PROXY_URL 的协议不受支持',
        hint: `TELEAGENT_PROXY_URL 需带协议头（http:// 或 https://）且只支持 http(s)，当前值：${stripUserinfo(externalUrl)}`,
      })
      return false
    }
    externalHost = parsed.hostname === '' ? '127.0.0.1' : parsed.hostname
    externalPort = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
    // origin 天然不含 user:pass，卡片上不会回显凭据
    externalDisplay = parsed.origin
    // ⚠ URL 里带 user:pass 时，这个地址能连通也不能用：undici 构造 Request 会抛
    //   `Request cannot be constructed from a URL that includes credentials`，
    //   每条推理请求都一样。只探端口就报「正常」等于把必然失败说成健康。
    //   这里直接判不可用，并让用户把凭据从 URL 里拿出去。
    //
    //   ⚠ 此时**不能**把 externalRecoverable 置真：凭据是地址本身的属性，不是
    //     「暂未启动」。若允许 probe() 在 mode='none' 里重探端口，端口一通就会
    //     翻成 available:true，卡片显示绿色「已恢复」而请求照旧全部抛错 ——
    //     比原来更糟（启动判定与探测判定直接矛盾）。
    if (parsed.username !== '' || parsed.password !== '') {
      logger.warn('dsh-teleagent-connect: TELEAGENT_PROXY_URL 含 user:pass，无法用于推理请求')
      pushFailure({
        reason: `外部代理地址里带账号密码（${externalDisplay}），这类地址无法用于推理请求`,
        hint: '把凭据从 TELEAGENT_PROXY_URL 里去掉（改用代理自身的 IP 白名单或本机免鉴权）。',
      })
      return false
    }
    externalUsable = true
    return true
  }

  /** 外部代理的注入地址（去掉尾部斜杠，避免拼出 `//superCowork`）。 */
  const externalBaseUrl = (): string => externalUrl.replace(/\/$/, '')

  /** 探一次外部代理并据此定 mode/baseUrl；返回是否可用。 */
  const tryExternal = async (): Promise<boolean> => {
    if (externalUrl === '' || !loadExternalConfig()) return false
    if (!(await probePort(externalPort, externalHost))) return false
    mode = 'external'
    baseUrl = externalBaseUrl()
    logger.info(`dsh-teleagent-connect: 使用外部代理 ${externalDisplay}`)
    return true
  }

  /**
   * 真正拉起本地 exe 并等端口就绪；失败抛错（原因已记录在 `startFailure`）。
   *
   * 只由 `ensure()` 调用 —— 启动期绝不走到这里（AC1）。
   */
  const raiseLocal = async (): Promise<void> => {
    // 端口已有监听 → 直接复用，绝不重复 spawn（可能是上一次没清理干净，也可能是
    // 用户自己起的）。这里不区分「谁知道这个进程」：`child === undefined` 就说明
    // 不是插件拉起的，probe() 会如实标注。
    if (await probePort(port)) {
      baseUrl = localBaseUrl
      logger.info(`dsh-teleagent-connect: 端口 ${port} 已有代理在监听，直接复用`)
      return
    }
    // 上次拉起的进程还活着但端口不通（卡死/被挂起）：再 spawn 一个只会抢端口，
    // 必须明确报错让用户处理。
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      startFailure = {
        reason: `指纹代理进程在运行但端口 ${port} 不可连接`,
        hint: '确认 teleagent-tls-proxy.exe 没有被安全软件挂起；重启 DSH 可重新拉起。',
      }
      throw new Error(startFailure.reason)
    }
    // 走到这里：要么从未拉起，要么上次拉起的进程已经退出（请求驱动地再拉一次）
    if (exePath === undefined || !existsSync(exePath)) {
      startFailure = {
        reason: '未找到指纹代理程序（tls-proxy/bin/teleagent-tls-proxy.exe）',
        hint: '把 teleagent-tls-proxy.exe 放到插件的 tls-proxy/bin/ 目录，或检查 TELEAGENT_PROXY_EXE。',
      }
      throw new Error(startFailure.reason)
    }

    const spawned = spawnProxy(exePath, port, logger)
    if (spawned === undefined) {
      // spawn 本身抛错（exe 存在但不是有效可执行文件、无执行权限等）
      startFailure = {
        reason: '指纹代理无法启动（spawn 失败：exe 损坏或无执行权限）',
        hint: '替换为完整可用的 teleagent-tls-proxy.exe，并确认它有执行权限。',
      }
      throw new Error(startFailure.reason)
    }
    child = spawned

    const deadline = Date.now() + START_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (await probePort(port)) {
        baseUrl = localBaseUrl
        startFailure = undefined
        logger.info(`dsh-teleagent-connect: 指纹代理已启动 → ${localBaseUrl}`)
        return
      }
      // 进程已经退出就没什么可等的了：早退让请求不用白等满 10 秒
      if (spawned.exitCode !== null || spawned.signalCode !== null) break
      await new Promise((r) => setTimeout(r, START_POLL_MS))
    }

    logger.warn('dsh-teleagent-connect: 指纹代理未能在 10s 内就绪')
    await stopChild(spawned, logger)
    if (child === spawned) child = undefined
    startFailure = {
      reason: '指纹代理启动后 10 秒内未监听端口（可能被安全软件拦截或 exe 版本不匹配）',
      hint: '检查 teleagent-tls-proxy.exe 是否被安全软件拦截、版本是否与插件匹配。',
    }
    throw new Error(startFailure.reason)
  }

  /** 子进程是否还活着；`undefined` = 没有插件拉起的子进程（复用监听或从未拉起）。 */
  const childAlive = (): boolean | undefined =>
    child === undefined ? undefined : child.exitCode === null && child.signalCode === null

  /**
   * 「上次确认的就绪状态是否仍然成立」。
   *
   * 没有子进程（复用别人的监听 / 外部代理 / 直连）时不能无条件信任 `ready`：
   * 那些路径没有可以轮询的生命周期，复用来的监听死掉后 `ready` 会永远停在 true，
   * 于是 `ensure()` 直接 resolve、一次 spawn 都不发 —— 卡片上「未启动（首次使用时
   * 自动拉起）」和「立即拉起」按钮双双失效，请求全部失败且没有任何错误提示。
   *
   * 所以 `child === undefined` 时也要探一次端口。成本是一次 TCP connect（复用路径
   * 本来就在被 `/status` 反复探测），换来的是「能自己恢复」。
   * 直连模式（没有代理地址）不需要探：它本来就不指向任何端口。
   */
  const stillReady = async (): Promise<boolean> => {
    if (!ready) return false
    const alive = childAlive()
    if (alive !== undefined) return alive
    // 本地模式：不管地址有没有注入都要探端口 —— 复用来的监听死掉后 `ready` 会永远
    // 停在 true，`ensure()` 就会静默 resolve、一次 spawn 都不发（卡片上的「自动拉起」
    // 和按钮双双失效）。不能用「地址未注入就当作直连」来短路：`index.ts` 的注入
    // 发生在 apply() 里，而 ensure() 可能先于它被调用。
    if (mode === 'local') return probePort(port)
    if (mode === 'external') return probePort(externalPort, externalHost)
    // mode === 'none'：只有「配了外部 URL」才值得探；完全没配是真直连，信任 ready
    if (externalUrl !== '') return probePort(externalPort, externalHost)
    return true
  }

  /**
   * 懒加载入口（AC3 / AC7）。
   *
   * 去重靠 `inFlight`：并发调用共享同一个 Promise，只有第一个真正 spawn。
   * 失败时它会被清空，所以下一次请求（或卡片按钮）能重试；成功后靠 `ready` 短路。
   */
  const ensure = (): Promise<void> => {
    // 并发去重必须在任何「是否需要再拉」的判断**之前**：否则第二个调用会自己
    // 走一遍判断，看到 ready 还是 false 就又 spawn 一个（AC7 的意义就在这）。
    if (inFlight !== undefined) return inFlight

    // stillReady() 会真的探端口（可能是异步的），所以整体包成 Promise。
    // 先占住 inFlight 再做探测，否则并发调用会各自探测、各自 spawn。
    const pending = (async (): Promise<void> => {
      if (await stillReady()) return
      // 走到这里说明需要（重新）拉起；把快照复位，让 probe() 如实反映过程
      ready = false
      starting = true
      try {
        if (mode === 'local') {
          // 成功时把地址写进 baseUrl；失败直接抛错（原因在 startFailure）
          await raiseLocal()
          setProxyBaseUrl(baseUrl)
          ready = true
          return
        }
        if (mode === 'external') {
          // 外部代理不归我们管：只确认此刻可达，不 spawn 任何东西。
          // sign.ts 的初值本来就是它，所以这里不必再 setProxyBaseUrl。
          if (!(await probePort(externalPort, externalHost))) {
            throw new Error(`外部指纹代理 ${externalDisplay}（TELEAGENT_PROXY_URL）不可达`)
          }
          setProxyBaseUrl(baseUrl)
          ready = true
          return
        }
        // mode === 'none'：启动期没启用代理。三种情况分开处理：
        //   a) 只配了外部 URL（地址可用、启动时没起来）→ 现探一次，通了就用
        //   b) 完全没配代理 → 这是设计上的「直连上游」模式，放行
        //   c) 配了 exe 却不可用 → 配置错误，必须报错（AC4：不许静默直连）
        if (externalUrl !== '' && (await tryExternal())) {
          setProxyBaseUrl(baseUrl)
          ready = true
          return
        }
        if (explicitExe === '' && externalUrl === '') {
          // 完全没配代理：既有设计上的「直连上游」模式，放行。不报错是因为这不是
          // 静默 —— 卡片会用 degraded() 红字明示「当前直连上游（TLS 指纹不伪装）」。
          ready = true
          return
        }
        throw new Error(failureText() === '' ? '指纹代理不可用' : failureText())
      } catch (error) {
        // 本地 exe 拉不起来时，仍给外部代理一次机会（保持懒加载之前的回退行为）
        if (mode === 'local' && externalUrl !== '' && (await tryExternal())) {
          setProxyBaseUrl(baseUrl)
          ready = true
          return
        }
        if (startFailure !== undefined) pushFailure(startFailure)
        throw error instanceof Error ? error : new Error(String(error))
      } finally {
        starting = false
      }
    })()

    inFlight = pending
    // ⚠ 清空必须挂在**外面**，不能写在上面那个 async 体的 finally 里：直连模式下
    //   函数体没有 await，会同步跑完 —— 那样 finally 先于 `inFlight = pending` 执行，
    //   清空被随后的赋值覆盖，`inFlight` 永远留着一个已完成的陈旧 Promise，之后所有
    //   ensure() 都直接短路，再也看不到代理复活。用 then 两种结果都清，且比较身份
    //   避免误清掉后来者。
    const clear = (): void => {
      if (inFlight === pending) inFlight = undefined
    }
    pending.then(clear, clear)
    return pending
  }

  /** 探测此刻的真实状态；见 `ManagedProxy.probe` 的说明。 */
  const probe = async (): Promise<ProxyState> => {
    // 「启动中」优先于一切分支：`ensure()` 正在拉起时，任何「未启动 / 启动失败」
    // 的说法都会误导用户去点按钮或改配置，而它其实只是还在等端口。
    if (starting) {
      return {
        available: false,
        baseUrl: '',
        detail: '指纹代理启动中…',
        hint: '首次拉起最多等 10 秒；长时间停在这里说明 exe 没起来，检查是否被安全软件拦截。',
        lazy: true,
        starter: false,
      }
    }
    if (mode === 'none') {
      // 启动时不可达不代表永远不可达：外部代理常常是稍后才起来的。出口本来就是
      // 那个 env 值（sign.ts 的初值），代理一起来流量就已经走它，这里只需把状态
      // 翻正。只有「地址本身可用」时才重探（见 externalRecoverable 的说明）；
      // 本地 exe 失败后也不重探 —— 子进程已 stop 掉，重探本地端口只会把别人的
      // 监听当成我们的。
      if (externalRecoverable && loadExternalConfig() && (await probePort(externalPort, externalHost))) {
        return { available: true, baseUrl: externalDisplay, detail: `外部指纹代理 ${externalDisplay} 已恢复` }
      }
      // 配了 `TELEAGENT_PROXY_EXE` 却找不到程序 / 配了 `TELEAGENT_PROXY_URL` 却不可达：
      // 两种都是「配了代理但用不上」，`ensure()` 会拒绝请求，不是直连。
      // 文案必须与实际行为一致，否则用户会以为自己只是「没伪装」而其实一条都没通。
      if (explicitExe !== '' || externalUrl !== '') {
        return refused(
          failureText() === '' ? '指纹代理不可用' : failureText(),
          failureHint(),
        )
      }
      return degraded(failureText() === '' ? '指纹代理未启用' : failureText(), failureHint())
    }
    if (mode === 'external') {
      return (await probePort(externalPort, externalHost))
        ? { available: true, baseUrl: externalDisplay, detail: `外部指纹代理 ${externalDisplay} 正常` }
        : degraded(`外部代理 ${externalDisplay}（TELEAGENT_PROXY_URL）此刻不可达`, EXTERNAL_UNREACHABLE_HINT)
    }

    // ── 本地 exe 模式 ────────────────────────────────────────────
    // 先看子进程再看端口 —— 进程退出后端口可能被别的进程接手，只看端口会把
    // 「已崩溃」误报成「正常」。被信号杀掉时 exitCode 仍是 null、signalCode 才有值，
    // 两者都算已退出。
    let alreadyExited: string | undefined
    if (child !== undefined) {
      const exit = child.exitCode !== null
        ? `code=${child.exitCode}`
        : child.signalCode !== null
          ? `信号 ${child.signalCode}`
          : ''
      if (exit !== '') alreadyExited = exit
    }
    if (alreadyExited !== undefined) {
      const portUp = await probePort(port)
      // 我们拉起的进程死了，但端口上又有东西在监听 —— 用户可能自己手动重启了
      // exe（hint 也建议这么做）。`proxyBaseUrl` 一直指着这个端口，所以流量
      // 此刻可能是通的。这时报「将全部失败」不准确，必须分开说。
      //
      // ⚠ 但端口可连 ≠ 是我们的代理：任何程序占住这个端口都会触发。所以这里
      //   **不**断言「请求可用」，只说明端口上确实有监听、插件不再监管它，让
      //   用户自己确认。断言可用会把「端口被无关程序占用」说成健康状态。
      return portUp
        ? {
            available: true,
            baseUrl: localBaseUrl,
            detail: `指纹代理进程已退出（${alreadyExited}），但 ${port} 端口上另有监听`,
            hint: '该监听不是插件拉起的（可能是你手动重启的 exe，也可能是别的程序），DSH 退出时不会清理它。',
          }
        : degraded(
            `指纹代理进程已退出（${alreadyExited}）`,
            '点「立即拉起」或下一次调用模型会重新拉起 teleagent-tls-proxy.exe；若反复退出，检查它是否被安全软件拦截。',
          )
    }

    const portUp = await probePort(port)
    if (portUp) {
      // ⚠ 端口可连 ≠ 流量走代理。地址只有在 `ensure()` / 启动期注入过之后才会写进
      //   `sign.ts`；如果端口是后来才出现的（用户手动起 exe、残留进程），此刻
      //   `inferUpstreamUrl()` 可能还指着直连上游 —— 那时报绿色「运行中」就是在说谎，
      //   真实情况是请求走直连、TLS 指纹裸露，而这正是插件要防的事。
      const injected = activeProxyBaseUrl() !== undefined
      // `child === undefined` 说明走的是「复用已有监听」分支：那个进程不是我们
      // 拉起的，`stop()` 是 no-op，DSH 退出时它会留下。用户必须知道。
      if (!injected) {
        return {
          available: false,
          baseUrl: '',
          // 中性叙述：端口确实在监听，但请求还没走它，不能说「运行中」也不能说失败
          detail: `${port} 端口有代理在监听，但当前请求尚未经过它（仍走直连上游）`,
          hint: '发一条消息或点「立即拉起」即可接入这个代理。',
          lazy: true,
          starter: true,
        }
      }
      return child === undefined
        ? {
            available: true,
            baseUrl: localBaseUrl,
            detail: `指纹代理运行中（${localBaseUrl}），但该进程不是插件拉起的`,
            hint: '这是端口上已有的监听（可能是你手动起的 exe，也可能是别的程序），DSH 退出时不会清理它。',
          }
        : { available: true, baseUrl: localBaseUrl, detail: `指纹代理运行中（${localBaseUrl}）` }
    }
    // 进程活着但端口不通：请求已经发往这个端口，会全部失败 —— 不能说成「未启动」。
    // 这条不给 starter 按钮：进程还在，ensure() 会以「进程在运行但端口不可连接」立刻
    // 失败，点了也没用；该做的是处理那个卡住的进程。
    if (child !== undefined) {
      return {
        available: false,
        baseUrl: '',
        detail: `指纹代理进程在运行但端口 ${port} 不可连接，请求会全部失败`,
        hint: '确认 teleagent-tls-proxy.exe 没有被安全软件挂起；重启 DSH 可重新拉起。',
      }
    }
    // 上次拉起失败过：这是故障，不是「还没启动」
    if (startFailure !== undefined) {
      return refused(`指纹代理启动失败（${startFailure.reason}）`, startFailure.hint)
    }
    // 从未拉起的正常待命状态（懒加载，AC1/AC5）
    return {
      available: false,
      baseUrl: '',
      detail: `指纹代理未启动（首次调用 TeleAgent 模型时自动拉起）`,
      hint: '代理就绪前模型请求会等它就绪（最多 10 秒）；也可以点「立即拉起」现在启动。',
      lazy: true,
      starter: true,
    }
  }

  /** 停止代理：只杀插件自己拉起的子进程（AC8）。 */
  const stop = async (): Promise<void> => {
    const active = child
    if (active === undefined) return
    child = undefined
    ready = false
    await stopChild(active, logger)
  }

  /**
   * 构造 `ManagedProxy`。
   *
   * ⚠ `baseUrl` 必须是 getter：懒加载下它要到 `ensure()` 成功那一刻才有值，而
   *   `ManagedProxy` 早在启动期就返回给调用方了。做成普通字段会让调用方永远读到
   *   创建时的空串。`available` 相反，它就是启动期快照，用普通字段。
   */
  const makeProxy = (): ManagedProxy => ({
    available: startAvailable,
    get baseUrl() {
      return baseUrl
    },
    stop,
    probe,
    ensure,
  })

  // ── 启动期：只做无副作用的准备，绝不 spawn（AC1）────────────────
  const exe = candidateExePaths().find((p) => existsSync(p))
  exePath = exe
  if (exe !== undefined) {
    mode = 'local'
    // 上一次没清理干净 / 用户自己在跑 → 复用而不是再拉一个，而且必须**立即**
    // 注入地址（否则会拖到第一次请求才连上，白白多等一轮）。
    if (await probePort(port)) {
      logger.info(`dsh-teleagent-connect: 端口 ${port} 已有代理在监听，直接复用（不是插件拉起的）`)
      baseUrl = localBaseUrl
      ready = true
      startAvailable = true
      return makeProxy()
    }
    logger.info(`dsh-teleagent-connect: 指纹代理待命，首次调用 TeleAgent 模型时拉起 → ${localBaseUrl}`)
    return makeProxy()
  }

  // 2) 外部托管的代理（没有自带 exe 时才在启动期处理；有 exe 时 exe 优先）
  if (externalUrl !== '') {
    if (await tryExternal()) {
      ready = true
      startAvailable = true
      return makeProxy()
    }
    if (loadExternalConfig()) {
      // 地址合法、只是暂时没启动 —— 这种可以在 probe() 里翻身
      externalRecoverable = true
      logger.warn(
        `dsh-teleagent-connect: TELEAGENT_PROXY_URL=${externalDisplay} 不可达（无回退直连，请求会全部失败）`,
      )
      pushFailure({
        reason: `外部代理 ${externalDisplay}（TELEAGENT_PROXY_URL）不可达`,
        hint: EXTERNAL_UNREACHABLE_HINT,
      })
    }
    return makeProxy()
  }

  // 3) 显式指定了 exe 但文件不存在：配置错误，不能让请求静默直连（AC4）
  if (explicitExe !== '') {
    logger.warn(`dsh-teleagent-connect: TELEAGENT_PROXY_EXE 指向的程序不存在：${explicitExe}`)
    pushFailure({
      reason: `TELEAGENT_PROXY_EXE 指向的程序不存在（${explicitExe}）`,
      hint: '检查 TELEAGENT_PROXY_EXE 路径；不设它则使用插件自带的 tls-proxy/bin/teleagent-tls-proxy.exe。',
    })
    return makeProxy()
  }

  // 4) 直连：本地 exe 和外部 URL 都没有
  logger.info(
    'dsh-teleagent-connect: 未找到指纹代理 exe（tls-proxy/bin/teleagent-tls-proxy.exe），' +
      '本次直连上游（TLS 指纹不伪装）',
  )
  // 不设 hint：这种情况「放 exe」正是对的建议，交给卡片的通用提示
  pushFailure({ reason: '未找到指纹代理程序（tls-proxy/bin/teleagent-tls-proxy.exe）' })
  return makeProxy()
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
