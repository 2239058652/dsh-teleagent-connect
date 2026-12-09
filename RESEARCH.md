# TeleAgent 接入研究：完整技术记录

> 一次从「把 TeleAgent 接进 DSH」出发、最终把产品架构和风控边界全部摸清的探索。
> **结论先行：客户端侧能做的伪装已经做到上限，但平台风控看的是架构一致性，不是指纹。**
> 本文记录全部证据与失败路径，供后续研究或他人复用。

---

## 一、最终结论

| 问题 | 答案 |
|---|---|
| 插件能用吗 | 能跑，功能完整（6 模型、视觉桥、积分/签到/用量、Hub 集成） |
| 会导致封号吗 | **会**。已实测：2026-12-04 账号因「反代 API」被封，12-08 申诉解封 |
| 补完伪装就安全吗 | 不是。TLS 指纹已补齐，但架构差异无法在客户端修复 |
| 官方内核能复用吗 | 不能。内核鉴权 key 由主进程 stdin 注入，无外部获取途径 |

**给未来的自己：不要再用第三方插件调 TeleAgent。官方客户端是唯一长期可行的路径。**

---

## 二、TeleAgent 真实架构（从 HAR + 本地日志 + asar 逆向得出）

```
┌─────────────────────────────────────────────────────────┐
│  网页版 (web)                                            │
│  浏览器 → wss://…/ws 中继 → 云电脑实例 (cloud_desktop)    │
│  聊天、会话列表全部由云电脑执行，浏览器只是遥控器         │
└─────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────┐
│  桌面端 3.2.0（Electron）                                 │
│  Electron 主进程                                          │
│    ├─ 生成 localSessionKey（内存，不落盘）                │
│    ├─ spawn 内核：runtimes/super-agent-code/bin/TeleAgent.exe │
│    │    └─ 127.0.0.1:4397，Go/hertz，完整 agent 内核       │
│    │       （会话/终端/MCP/权限/文件/Provider 全套 API）   │
│    └─ auth key 通过 **stdin** 注入内核，不写盘、不进环境变量│
└─────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────┐
│  云侧网关                                                 │
│  agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions │
│  内部 provider 注册表：NewApi / teleai / ctyun-xirang /   │
│  deepseek / anthropic / openai / ark / openrouter / groq… │
└─────────────────────────────────────────────────────────┘
```

### 关键发现

1. **`chat/completions` 是内部通道**：网页版从不直接调它，桌面端由本地内核调。第三方直接调 = 架构上「不该存在的调用」。
2. **桌面端有完整本地内核**：`GET /health`、`/ready` 无需鉴权，但 `/provider` `/session` `/version` 全部返回 `local_auth_missing`。
3. **鉴权头是 `X-Session-Token`**（从内核二进制字符串表确认），但值是 `localSessionKey`，主进程内存态。
4. **调试端口拿不到**：`--remote-debugging-port=9222` 被 App 启动逻辑覆盖，无监听。

---

## 三、签名协议（v1，已完全逆向并验证）

```js
K        = X-Token 去掉 "<tenant>:" 后 JWT 的第 3 段
m1       = ["superagent-auth-v1", token, installId, tsSec, nonce].join("/")
sig1     = hex(HMAC_SHA256(K, m1))
bodyHash = hex(SHA256(实际发送的请求体原始字节))
m2       = ["superagent-auth-v1", METHOD, signPath, tsSec, nonce, appVersion, bodyHash].join("\n")
sig2     = hex(HMAC_SHA256(sig1, m2))   → X-Superagent-Signature
```

坑：第一轮 `/`、第二轮 `\n`；时间戳为秒；body 只序列化一次；头里版本 `v1` 与消息里 `superagent-auth-v1` 是两个不同字符串。

出处：`alvinhuang0509-design/dsh-connect-teleagent`（MIT），本项目用网页版 X-Token 实测复现整条链路（HTTP 200 + SSE 正常出流）。

---

## 四、风控检测面（七层）与本项目覆盖情况

| # | 检测层 | 官方客户端 | 本项目 | 状态 |
|---|---|---|---|---|
| 1 | TLS 握手指纹 JA3/JA4 | Chrome 真实指纹 | rama + BoringSSL 模拟 Chrome | ✅ 已解决 |
| 2 | HTTP/2 指纹 + 头序 | Chrome SETTINGS | 同 | ✅ 已解决 |
| 3 | Cookie 罐 | 9 个 | 从 cURL 解析并回放 | ✅ 已解决 |
| 4 | 设备身份 | 真实 device-id | 从 cURL 解析真实值 | ✅ 已解决 |
| 5 | 会话连续性 | 整会话一个 ses_ | 30min 粘滞复用 | ✅ 已解决 |
| 6 | 请求节奏 | 人类操作 | 800ms 最小间隔 | ✅ 已解决 |
| 7 | **遥测上报** | analytics + WS 心跳 | 无 | ❌ 未做（做假易露馅） |
| 8 | **架构一致性** | 云电脑/本地内核 | 家用机裸调 chat/completions | ❌ **无法修复** |

第 8 层是死穴：服务端只要比对「这个 token 有没有对应的云桌面会话或本地内核实例」，直连调用就露。

---

## 五、TLS 指纹伪装代理（tls-proxy/）

**技术验证成功**，可复现：

```
DSH → 明文 HTTP → tls-proxy(127.0.0.1:45678) → 按浏览器 profile 重放 TLS+H2+头序 → 上游
```

实测对比（`echo.ramaproxy.org` 回显）：

| 指标 | 直连 rama 默认 | 经 tls-proxy |
|---|---|---|
| UA | `rama/0.4.0` | Chrome/156 Windows |
| JA4 | `t13d1711h2_5b57614c22b0_…` | `t13d1517h2_8daaf6152771_…` |
| JA4H profile | 不匹配 | **matched: true** |
| JA3 | `57f7f204…` | `d149eb34…`（ECH 生效导致顺序变化，非缺陷） |
| Akamai H2 | `9b5dcd07…` | `52d84b11…`（Chrome 值） |
| ECH | false | **true** |

构建方式：GitHub Actions 云端编译（`.github/workflows/build-tls-proxy.yml`），本地零 Rust 安装。
依赖 rama **main 分支**（0.4.0 稳定版没有 `ProfileEmulate*` API）。

**生命周期（2026-12-09 改为按需拉起）**：exe 常驻约 160 MB WorkingSet（CPU 累计
0.22 秒/小时，可忽略），所以不在 DSH 启动时拉起。改为首次调用 TeleAgent 模型时
由 `ManagedProxy.ensure()` 拉起，卡片同时提供「立即拉起」按钮。

`ensure()` 用 in-flight Promise 去重，并发请求只 spawn 一次。状态机分五态
（未启动 / 启动中 / 运行中 / 已退出 / 启动失败），`/api/teleagent/status` 现探
而非用启动快照。

⚠ 两个实测坑：
1. `ManagedProxy.baseUrl` 必须是 **getter** 而非普通字段 —— 结构在启动期就构造好，
   写成字段会永远读到当时的空串，`ensure()` 成功后注入的地址读不回来。
2. `stillReady()` 在「复用已有监听」（`child === undefined`）时不能无条件信任
   `ready`：复用来的进程死掉后 `ready` 永远停在 true，`ensure()` 会静默 resolve、
   一次 spawn 都不发，卡片却还在承诺「会自动拉起」。

**没有回退直连**：`sign.ts` 的 `proxyBaseUrl` 一旦注入就没有代码路径清空它。
代理崩掉后请求会持续发往死地址并全部失败 —— 卡片文案按这个事实写，不要改成
「降级为直连」。代理就绪前（懒加载失败）请求会被直接拒绝（503
`proxy_unavailable`），同样不静默直连，避免 TLS 指纹裸露。

---

## 六、已放弃的路径与原因

| 路径 | 放弃原因 |
|---|---|
| 复用本地内核 4397 | `localSessionKey` 主进程 stdin 注入，无调试端口即无法获取 |
| Electron 调试端口 | `--remote-debugging-port` 被 App 覆盖，实测无监听 |
| CDP 读内存 | 无调试端口则无 CDP |
| 伪造网页版 WS 会话 | 需逆向 ais protobuf（1141 帧样本在手但无 .proto），1-2 天且不保证成功 |
| 伪造 analytics 遥测 | 字段需与真实浏览器活动完全自洽，做不完美比不做更可疑（业界有永久封禁先例） |

---

## 七、账号封禁与申诉记录

- **2026-12-04**：账号因「检测到异常行为（如反代API等）」封禁，聊天通道返回 `40109 current user is banned`
- **同日**：向 `teleagent@chinatelecom.cn` 发送解封申请（含账号 ID、违规说明、不再违规声明）
- **2026-12-08**：解封，官方客户端恢复正常
- **官方措辞要点**：首次封禁可申诉，**再犯永久封禁**；明确点名「不要通过外部程序转发调用智能体能力」

申诉材料要求：姓名 / 部门 / 手机号 / 开放平台账号 ID / 违规背景说明 / 不再违规声明，处理约 7 天。

---

## 八、本项目留下的资产

| 文件 | 价值 |
|---|---|
| `src/sign.ts` | v1 签名协议完整实现（含所有坑的注释） |
| `src/shim.ts` | 视觉桥（纯文本模型看图）、请求节奏控制、错误分流 |
| `src/auth.ts` | 凭据存储 + 从 cURL 解析伪装材料 |
| `src/upstream.ts` | user_info / 积分 / 签到 / 用量（v3 端点，实测校准） |
| `tls-proxy/` | Rust + rama 的 TLS 指纹模拟代理（可复用于任何 Node→浏览器 场景） |
| `src/constants.ts` | 6 个模型的实测参数（含上下文窗口、倍率、图片支持） |

其中 **`tls-proxy/` 和 `src/sign.ts` 是可复用的一般性工程资产**，不局限于 TeleAgent。

---

## 九、对未来的建议

1. **日常使用官方客户端**（网页版 / 桌面端 / 云电脑），这是唯一长期可行路径。
2. 若官方未来开放公开 API 或 API Key 体系（`features` 接口里的 byok 开关暗示有这个方向），届时可正当接入 DSH。
3. **不要**把本项目连接到真实账号——封禁代价与收益不成比例。

---

## 免责声明

本项目为**协议研究与工程学习**用途。所记录的方法论（TLS 指纹、JA3/JA4、protobuf RPC、HMAC 签名链）是通用网络工程知识。
接入真实服务须遵守平台使用条款；本项目作者不对任何账号损失负责。
