# dsh-teleagent-connect

> ⚠️ **本项目已归档，不建议用于真实账号。**
>
> 2026-12-04 该插件因「反代 API」导致账号被封（12-08 申诉解封）。经完整研究确认：
> 客户端侧伪装能做到的上限本项目已全部实现，但**平台风控看的是架构一致性而非指纹**，
> 直连调用无法长期存活。请使用官方客户端。
>
> 完整技术记录（架构逆向、七层检测面、TLS 指纹代理、失败路径）见 **[RESEARCH.md](./RESEARCH.md)**。

把**天翼 AI 星辰超级智能体（TeleAgent）**的模型接进 DeepSeek Harness。

与其他 `*-connect` 插件不同的关键点：TeleAgent 云网关是**标准 OpenAI 协议** ——
`system` / `tools` / 多轮 `messages` 全部由客户端提供，**服务端不注入任何提示词**
（2026-11-26 实测：两条短消息 `prompt_tokens=39`，模型思维链只引用客户端发的
system）。所以这是「纯 API 调用」：DSH 的系统提示词、工具定义原样透传，原生
function calling 由 DSH 执行。

```
dsh / pi-ai (openai-completions)
   │  Authorization: Bearer <本进程随机密钥>
   ▼
shim (127.0.0.1:随机端口)
   │  X-Token + X-Superagent-Signature（每次现签，body 原字节参与签名）
   ▼
tls-proxy (127.0.0.1:45678，按需拉起)
   │  重放 Chrome 的 TLS ClientHello / HTTP2 SETTINGS / 头序
   ▼
https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions
```

## 指纹代理是**按需**拉起的

`tls-proxy/bin/teleagent-tls-proxy.exe` 常驻约 160 MB，所以不在 DSH 启动时拉起：

| 时机 | 行为 |
|---|---|
| DSH 启动 | **不启动**代理，零内存占用 |
| 首次调用 TeleAgent 模型 | 自动拉起，等端口就绪后再发请求（约 300 ms） |
| 之后的消息 | 直接复用，无额外延迟 |
| 代理中途崩溃 | 下次调用自动重拉 |
| 卡片上的「立即拉起」按钮 | 手动提前拉起 |
| 启动时端口已被占用（如残留进程） | 直接复用该监听，**不**拉起新进程 |

设置卡片会如实显示代理状态：未启动 / 启动中 / 运行中 / 已退出 / 启动失败。
「已退出」与「启动失败」时请求会**明确报错**，不会静默直连 —— 静默直连会让
TLS 指纹裸露，正是本插件要避免的事。

⚠ 复用来的监听不是插件拉起的，DSH 退出时不会清理它。

## 模型

| modelID | 名称 | 上下文 | 输出 | 图片 | 积分倍率 |
|---|---|---|---|---|---|
| `chat-pro` | 智能（智能路由） | 1M（云电脑设置页） | 65536 | ✅ | x0.6 |
| `chat-flagship` | 旗舰 | 1M（云电脑设置页） | 65536 | ✅（桥转述） | x1.0 |
| `chat-flash` | 极速 | 1M（云电脑设置页） | 65536 | ✅ | x0.2 |
| `xing4.1-preview` | Xing4.1-Preview（尝鲜，限时免费） | 1,024,000（官方公布：896K 入 + 128K 出） | 128,000 | ✅（桥转述） | 免费 |
| `qwen4-max` | Qwen4-Max（尝鲜） | 1M（未验证，官方未公布） | 65536 | ✅（桥转述） | x2.1 |
| `kimi-k3.1-pro-a` | Kimi K3.1 Pro（尝鲜） | 1M（未验证，官方未公布） | 65536 | ✅（桥转述） | x4.3 |

列出官方在售的 3 个预置档 + 尝鲜档 `xing4.1-preview`（星辰自研开源模型本体，
285B/17B MoE、Apache 2.0，限时免费期倍率为空按 0 计）。曾有 `chat-lite`
（x0.5）/ `chat-nano`（x0.1）两个隐藏档位——不在官方选择器但 API 实测仍可
路由（nano 实测 256K 上下文），随时可能下线，插件不收录；要用见
`src/constants.ts` 里的注释行。

上下文窗口官方 API 不公布（`context_limit: null`）。1M 来自云电脑客户端
「模型设置」页对「预置模型 3 模型」的显示（官方 UI）。窗口按
**输入+输出总量** 计。

积分按 **tokens × 模型倍率** 计费；每天有签到积分可领（卡片里一键领取）。

## 图片：原生读图 + 视觉桥

网关只原生放行 `chat-flash` 收 `image_url` 内容块。其余档位要么直接 400/1210，
要么（`chat-pro`）被智能路由随机丢给纯文本后端 —— 实测 3 连发 1 次收图但模型
自述看不见、2 次拒绝。所以：

```
chat-flash 带图  → 原图直接发给上游（原生读图）
其他档位带图     → shim 调官方视觉模型 vision-standard 转成文字描述
                 → 把 image_url 块原位替换成描述文本 → 转发原模型
```

`vision-standard` 是官方客户端内置 `image_understanding` 工具用的专用视觉模型
（不出现在模型选择器里）。调用它必须同时发
`X-Teleai-Run-Unit-Type: tool_call` —— 只改这个头而模型仍用 `chat-*`，模型会回
「我看不到图片」。

- 同一张图按内容哈希缓存（LRU 100 张，仅内存）——历史重放不重复付费
- 图片任一边 < **14 px** 时不发上游（官方限制，会回 `Image dimensions are too small`），
  直接注入占位文本
- 视觉调用失败时注入占位文本，会话不会 400 炸掉
- 代价：每张新图多 ~2-5 秒与一次视觉模型调用；被转述的档位「看」到的是文字，
  OCR/图表转写很准，纯视觉细节（色彩渐变等）会降级
- `vision-standard` 的计费倍率**未知**（未实测）
- profile 是手工构造的（不走宿主 `resolveProfiles()`）：DSH 0.2.3 起读的 `maxImageBytes` 与 `requestImageBudgetCount`（取 4，单图上限仍 1 MiB）都写在 `src/adapter.ts` 的 `profileFields` 里；漏掉 `requestImageBudgetCount` 会让单图上限算成 `NaN`，带图请求报 `Image request maxImageBytes must be a positive integer.`（`INVALID_ATTACHMENT_REF`）。

## 登录

设置 → 插件 → TeleAgent →「粘贴 token 登录」：

1. 浏览器打开 `agent.teleai.com.cn` 并登录
2. DevTools → Network → 任一 `/superCowork/sapi/` 请求
3. 复制请求头 `X-Token` 的完整值（含 `<tenant>:` 前缀）粘贴提交

- token 约 **30 天**有效（从 JWT `exp` 解出，卡片显示剩余时间）
- `device_id` / `install_id` 是客户端自造的随机 UUID，首次登录生成并持久化
  （换设备身份会提高风控命中率，不要删）

## 签名协议（v1）

两轮嵌套 HMAC-SHA256，小写 hex。签名算法参考
[alvinhuang0509-design/dsh-connect-teleagent](https://github.com/alvinhuang0509-design/dsh-connect-teleagent)（MIT），
本插件已用网页版 X-Token 实测复现整条链路（HTTP 200，SSE 正常）。

```
K        = X-Token 去掉 "<tenant>:" 后的 JWT 第 3 段
m1       = ["superagent-auth-v1", token, installId, tsSec, nonce].join("/")
sig1     = hex(HMAC_SHA256(K, m1))
bodyHash = hex(SHA256(实际发送的请求体原始字节))
m2       = ["superagent-auth-v1", METHOD, signPath, tsSec, nonce,
            appVersion, bodyHash].join("\n")
sig2     = hex(HMAC_SHA256(sig1, m2))   => X-Superagent-Signature
```

坑（全部实测验证过）：

- 第一轮 `/`、第二轮 `\n`，分隔符不同
- 时间戳是**秒**；毫秒回 40103
- body 只序列化一次，签名与发送用同一份字节
- 头里的版本是 `v1`，消息里的方案常量是 `superagent-auth-v1` —— 两个不同字符串

## 构建

```sh
pnpm install
pnpm run check     # typecheck + build
```

## 安装（web profile）

```sh
dsh plugin --profile web add C:/Users/22390/Desktop/dsh-plugins/dsh-teleagent-connect
```

重启 DSH 后，「设置 → 模型」出现 `teleagent` 路由的 5 个模型。

## 风险与免责

- 本项目是对本机已登录客户端行为的**互操作研究**，请遵守 TeleAgent 使用条款
- 请求与官方客户端可区分（TLS 指纹、请求节奏），上游协议升级可能需要适配
- 上游 apiKey 是官方客户端内置常量，出处见 `src/constants.ts`

## License

MIT
