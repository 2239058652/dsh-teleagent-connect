# dsh-teleagent-connect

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
https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions
```

## 模型

| modelID | 名称 | 上下文 | 输出 | 图片 | 积分倍率 |
|---|---|---|---|---|---|
| `chat-pro` | 智能（智能路由） | 1M（云电脑设置页） | 65536 | ✅ | x0.6 |
| `chat-flagship` | 旗舰 | 1M（云电脑设置页） | 65536 | ❌ | x1.0 |
| `chat-flash` | 极速 | 1M（云电脑设置页） | 65536 | ✅ | x0.2 |
| `chat-lite` | 轻量 | 256K | 65536 | ❌ | x0.5 |
| `chat-nano` | 轻速 | 256K（实测） | 65536 | ❌ | x0.1 |

上下文窗口官方 API 不公布（`context_limit: null`）。1M 来自云电脑客户端
「模型设置」页对「预置模型 3 模型」的显示（官方 UI）；256K 是实测值
（2026-11-26 发 262145 token 被 400 拒绝，报错给出上限 262144，被拒请求
不计费）。窗口按 **输入+输出总量** 计。

积分按 **tokens × 模型倍率** 计费；每天有签到积分可领（卡片里一键领取）。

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
