# teleagent-tls-proxy

TeleAgent 本地 TLS 指纹对齐代理（**学习研究项目**）。

```
DSH / 插件 shim (Node)
   ↓ 明文 HTTP（x-* 签名头原样保留）
本代理 127.0.0.1:45678
   ↓ rama + BoringSSL：按浏览器 profile 重放 TLS 握手 + HTTP/2 设置 + 头序
agent.teleai.com.cn
```

Node.js 无法伪造 TLS 握手指纹（JA3/JA4），这是直连式插件与官方客户端之间
唯一无法在 JS 层修复的检测面。本代理把它挪到原生层解决。

## 构建前提（Windows）

BoringSSL 后端需要完整原生工具链：

```powershell
winget install Rustlang.Rustup
winget install Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
winget install Kitware.CMake
winget install NinjaBuild.Ninja
winget install StrawberryPerl.StrawberryPerl   # BoringSSL 构建需要 perl
```

Rama 0.4.0 要求 Rust ≥ 1.96（rustup 会自动装最新稳定版）。

## 构建与运行

```powershell
cd tls-proxy
cargo build --release
# 运行（保持窗口开启）
.\target\release\teleagent-tls-proxy.exe
```

## 插件侧启用

shim 通过环境变量感知代理（见 `src/sign.ts`）：

```powershell
# 在启动 DSH 的终端里设置
$env:TELEAGENT_PROXY_URL = "http://127.0.0.1:45678"
$env:TELEAGENT_PROXY_PROFILE = "john-ua_chrome"   # profile 标签
```

未设置时 shim 直连上游，行为与之前完全一致。

## 指纹自检（无需账号）

```powershell
# 1. 对比直连 vs 代理的 JA3：
node -e "fetch('https://agent.teleai.com.cn/').then(r=>console.log(r.status))"
# 2. 经代理访问 rama 的 echo 服务，查看它报告的指纹：
curl http://127.0.0.1:45678/ -H "Proxy-Authorization: Basic am9obg=="
# echo.ramaproxy.org 会返回 JA3/JA4/PeetPrint——与官方 Chrome 的期望值对照
```

## 已知边界

- profile 标签词表（`ua_chrome` / `ua_macos` / …）需对照 rama 内嵌数据库确认，
  可用 `rama` CLI 或 echo 服务枚举
- BoringSSL 后端编译较重（首次构建 10-20 分钟）
- 本项目为学习研究用途；接入真实账号属违反平台规范的行为，风险自负
