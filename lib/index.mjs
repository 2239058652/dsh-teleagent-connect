import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chmod, mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { resolveImageAttachmentAccess, resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
import { createServer } from "node:http";
import { once } from "node:events";
// src/constants.ts
/**
* TeleAgent（天翼 AI 星辰超级智能体）产品常量与模型表。
*
* 签名/网关常量的出处与正确性验证：
*   - 签名协议来自 alvinhuang0509-design/dsh-connect-teleagent 的 lib/sign.js（MIT），
*     该实现已在 2026-11-04 用真实账号单次请求验证 HTTP 200；
*   - 本插件在 2026-11-26 用网页版 X-Token + 自造 installId 复现了同一条链路
*     （POST /api/v1/chat/completions → 200 text/event-stream）。
*
* @module dsh-teleagent-connect/constants
*/
/** 渠道级 apiKey，官方客户端内置常量（不是用户凭据）。 */
const CHANNEL_API_KEY = "sk-qvp4m6h9g20uM6PgYP7E";
/** 云网关验过的客户端版本（签名消息里的 appVersion 必须与 X-App-Version 头一致）。 */
const APP_VERSION = "2.5.0";
/** 签名消息内的方案常量 —— 注意它不是头里的版本值，两个字符串不同。 */
const SIGN_SCHEME = "superagent-auth-v1";
const API_BASE = "https://agent.teleai.com.cn/superCowork/sapi";
/** 推理端点路径。 */
const INFER_PATH = "/api/v1/chat/completions";
/** 业务端点（只带 X-Token，不签名）。 */
const USER_INFO_PATH = "/cowork/user_info";
const USER_CENTER_PATH = "/user/portal/companyStore/userCenter";
/**
* 今日用量统计。
*
* ⚠ 旧接口 `/superCowork/sapi/user/portal/usage/stats/overview` 已废弃
*   （2026-11-27 实测恒返 0，而官方门户有真实消耗）；新版门户走独立的
*   meter 网关（不带 /superCowork/sapi 前缀）：
*   `/meter/super-agent/user/portal/usage/summary?startDate=&endDate=`
*   → `{todayTaskCount, todayCallCount, todayPointsUsed, todayPointsAdded}`
*   （正是官方「用量统计」页四个卡片的数据源）。
*/
const USAGE_SUMMARY_BASE = "https://agent.teleai.com.cn/meter/super-agent/user/portal/usage/summary";
const DAY_TASK_PATH = "/user/portal/companyStore/v3/checkDayTask";
const CHECK_TASK_PATH = "/user/portal/companyStore/checkTask";
const DAILY_LOGIN_TYPE = "daily_login";
const ROUTE_TARGET = "ops-gateway";
const USER_AGENT = "super-agent/1.0";
/** 上游请求超时。 */
const REQUEST_TIMEOUT_MS = 12e4;
/**
* 视觉桥模型 —— 官方客户端内置 `image_understanding` 工具用的专用视觉模型。
*
* 出处：第三方 teleagent-proxy（liao96312）dump 官方内核进程内存取得的真实请求：
*   POST /superCowork/sapi/api/v1/chat/completions
*   X-Teleai-Run-Unit-Type: tool_call
*   {"model":"vision-standard", ...}
* 原作者实测：**只**把 run-unit-type 改成 tool_call、模型仍用 chat-pro → 模型回
* 「我看不到图片」；必须同时换成 vision-standard 才生效。所以视觉桥调用必须
* 「vision-standard + tool_call」成对出现（见 shim.ts describeImage）。
*
* 它是官方内部工具模型、不出现在 `model-options` 目录里，因此**不进 MODELS 表**，
* 也不该出现在用户选择器里。
*
* ⚠ 旧做法（2026-11-27 起）是让 chat-flash 这个聊天档兼职看图转文字——那是网关
*   当时只放行 chat-flash 收图的权宜之计，与官方用法完全不同，现已废弃。
*/
const VISION_BRIDGE_MODEL = "vision-standard";
/**
* 原生能吃图片、不该走视觉桥的档位。
*
* `chat-flash` 是网关唯一原生放行 `image_url` 内容块的聊天档（实测可用；`chat-pro`
* 会随机路由到纯文本后端、`chat-flagship` 直接 400/1210）。对它做视觉桥是**倒退**：
* 多花一次上游调用，还把原图降级成一段文字转述。所以桥只服务「不能看图的档位」。
*
* ⚠ 这份名单只描述**网关入口**的放行情况，与「模型底层有没有视觉」无关。
*/
const NATIVE_IMAGE_MODELS = ["chat-flash"];
/** 视觉桥的看图提示词：要求逐字转写，下游模型只能靠这段文字「看」图。 */
const VISION_BRIDGE_PROMPT = "请客观、详尽地描述这张图片，供无法看图的模型使用：逐字转写所有可见文字与数字；说明图表/界面/文档的结构、颜色与布局；如有代码或表格，完整转写。不要评价，不要省略。";
/**
* 静态模型表。
*
* 只列官方在售的 3 个预置档 + 尝鲜档（网页选择器 / 云电脑设置页，2026-11-26/12-01，
* 2026-12-04 新增 qwen4-max / kimi-k3.1-pro-a 两个第三方尝鲜档）。
*
* ⚠ 曾有 `chat-lite`（x0.5）/ `chat-nano`（x0.1，256K 上下文实测）两个隐藏档位：
*   不在官方选择器里，但 2026-11-26 API 实测仍正常路由（200 出流）。因不在售
*   随时可能下线，本插件不收录 —— 要用的话把下面注释里的两行解开即可。
*
* 上下文窗口：`model-options` 的 `context_limit: null`（官方 API 不公布）。
*   - pro/flagship/flash **1M**：云电脑客户端「模型设置」页对「预置模型 3 模型」
*     显示「上下文长度 1M」（官方 UI，2026-11-26）。⚠ 该值是个下拉框——若长度
*     按请求可选，API 裸请求的默认档位可能低于 1M；若日后出现 >400K 的 400
*     报错，回来查这个参数。窗口按**输入+输出总量**计。
*
* ⚠ `model` 字段直接用官方 id；3 个预置档实测可用（每个都发过真实请求），
*   `xing4.1-preview` 仅有 model-options 元数据佐证（刚上线，未发过真实推理请求）——
*   首次使用若 400/404，先确认官方没把这个尝鲜档下线。
*/
const MODELS = [
	{
		id: "chat-pro",
		name: "智能 · x0.6",
		contextWindow: 1e6,
		maxTokens: 65536,
		supportsImages: true,
		creditsRate: .6
	},
	{
		id: "chat-flagship",
		name: "旗舰 · x1.0",
		contextWindow: 1e6,
		maxTokens: 65536,
		supportsImages: true,
		creditsRate: 1
	},
	{
		id: "chat-flash",
		name: "极速 · x0.2",
		contextWindow: 1e6,
		maxTokens: 65536,
		supportsImages: true,
		creditsRate: .2
	},
	{
		id: "xing4.1-preview",
		name: "Xing4.1-Preview · 免费",
		contextWindow: 1024e3,
		maxTokens: 128e3,
		supportsImages: true,
		creditsRate: 0
	},
	{
		id: "qwen4-max",
		name: "Qwen4-Max · x2.1",
		contextWindow: 1e6,
		maxTokens: 65536,
		supportsImages: true,
		creditsRate: 2.1
	},
	{
		id: "kimi-k3.1-pro-a",
		name: "Kimi K3.1 Pro · x4.3",
		contextWindow: 1e6,
		maxTokens: 65536,
		supportsImages: true,
		creditsRate: 4.3
	}
];
/** 全部模型（展示顺序即此顺序）。 */
function allModels() {
	return MODELS;
}
// src/sign.ts
/**
* TeleAgent 云网关请求签名 —— 修正版 `v1` 协议（两轮嵌套 HMAC-SHA256，小写 hex）。
*
*   K        = X-Token（`<tenant>:<JWT>` 形状）去掉 tenant 后 JWT 的第 3 段
*   m1       = ["superagent-auth-v1", token, installId, tsSec, nonce].join("/")
*   sig1     = hex(HMAC_SHA256(K, m1))
*   bodyHash = hex(SHA256(实际发送的请求体原始字节))
*   m2       = ["superagent-auth-v1", METHOD, signPath, tsSec, nonce,
*               appVersion, bodyHash].join("\n")
*   sig2     = hex(HMAC_SHA256(sig1, m2))  => X-Superagent-Signature
*
* 实测过的坑（2026-11-26 本插件用网页版 X-Token 复现整条链路成功）：
*   - 第一轮分隔符是 `/`，第二轮是 `\n` —— 两者不同，是最容易踩的坑；
*   - 密钥是 JWT 签名段，不是 channel apiKey，也不是什么服务端下发的 session key；
*   - 时间戳是 unix **秒**（10 位）；毫秒会回 40103 时间不同步；
*   - body 哈希必须覆盖**实际发送**的字节：签名与 fetch 用同一个字符串，
*     绝不能签完再重新序列化；
*   - 头里的版本是 `v1`（X-Superagent-Sign-Version），消息里的方案常量是
*     `superagent-auth-v1` —— 两个不同的字符串；
*   - 编码是小写 hex（不是 base64url）；
*   - nonce 是带连字符的 UUID，在 m1、m2 和头里复用同一个值；
*   - `X-SA-*` 那组头完全不发：云网关不验它，发了只是噪声。
*
* 协议出处：alvinhuang0509-design/dsh-connect-teleagent（MIT），
* 参考 liao96312/teleagent-proxy 的 docs/signature-algorithms.md。
*
* @module dsh-teleagent-connect/sign
*/
/** 内核 tracking id 用的 base62 字母表。 */
const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
function base62(n) {
	let s = "";
	for (let i = 0; i < n; i++) s += B62[randomBytes(1)[0] % 62];
	return s;
}
/** 内核形状的 `<prefix>_<12hex><14base62>` tracking id（如 `ses_…`）。签名不校验它。 */
function trackingId(prefix) {
	return `${prefix}_${((~Date.now() >>> 0).toString(16) + randomBytes(3).toString("hex")).slice(0, 12).padEnd(12, "0")}${base62(14)}`;
}
/** UUIDv7，对应内核的 X-Request-Id 形态。签名不校验它。 */
function uuidv7() {
	const b = randomBytes(16);
	const ms = Date.now();
	b.writeBigUInt64BE(BigInt(ms), 0);
	b[6] = b[6] & 15 | 112;
	b[8] = b[8] & 63 | 128;
	const h = b.toString("hex");
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
/** 从 `<tenant>:<JWT>` 形状的 X-Token 里提取 HMAC 密钥（JWT 第 3 段）。 */
function signingKeyOf(token) {
	const parts = (token.includes(":") ? token.split(":").slice(1).join(":") : token).split(".");
	if (parts.length < 3 || parts[2] === "") throw new Error("teleagent: X-Token 不是 <tenant>:<JWT> 形状，无法提取签名密钥");
	return parts[2];
}
/** 计算 v1 `X-Superagent-Signature`（64 位小写 hex）。 */
function computeSignature(args) {
	const { token, installId, tsSec, nonce, body } = args;
	const method = (args.method ?? "POST").toUpperCase();
	const signPath = args.signPath ?? "/superCowork/sapi/api/v1/chat/completions";
	const appVersion = args.appVersion ?? "2.5.0";
	const K = signingKeyOf(token);
	const m1 = [
		SIGN_SCHEME,
		token,
		installId,
		String(tsSec),
		nonce
	].join("/");
	const sig1 = createHmac("sha256", K).update(m1, "utf8").digest("hex");
	const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
	const bodyHash = createHash("sha256").update(bodyBuf).digest("hex");
	const m2 = [
		SIGN_SCHEME,
		method,
		signPath,
		String(tsSec),
		nonce,
		appVersion,
		bodyHash
	].join("\n");
	return createHmac("sha256", sig1).update(m2, "utf8").digest("hex");
}
/** 会话 id 的粘滞窗口：窗口内的请求复用同一个 session id。 */
const SESSION_STICKY_MS = 18e5;
let stickySession;
/** 取当前应使用的 session id（粘滞窗口内复用）。 */
function currentSessionId() {
	const now = Date.now();
	if (stickySession === void 0 || now - stickySession.at > SESSION_STICKY_MS) stickySession = {
		id: trackingId("ses"),
		at: now
	};
	else stickySession.at = now;
	return stickySession.id;
}
/** 连续请求之间的最小间隔（ms）。官方客户端是人类节奏，不是毫秒级连发。 */
const MIN_REQUEST_GAP_MS = 800;
let lastRequestAt = 0;
/** 等到距离上一次请求至少 MIN_REQUEST_GAP_MS。 */
async function respectRequestGap() {
	const wait = lastRequestAt + MIN_REQUEST_GAP_MS - Date.now();
	if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
	lastRequestAt = Date.now();
}
/** 把 cookie 罐拼成 Cookie 头值。 */
function cookieHeaderValue(cookies) {
	if (cookies === void 0) return void 0;
	const pairs = Object.entries(cookies).filter(([, v]) => typeof v === "string" && v !== "");
	return pairs.length === 0 ? void 0 : pairs.map(([k, v]) => `${k}=${v}`).join("; ");
}
/**
* 组装一条推理请求的完整头集合。
*
* ⚠ `body` 必须与传给 fetch 的字节完全一致：网关会重算 bodyHash。
*
* ⚠ `runUnitType` **不参与签名**（`computeSignature` 只覆盖 signPath / body /
*   ts / nonce / appVersion），改它不影响 `X-Superagent-Signature`。
*
* @param args.body 实际发送的请求体原始字符串/Buffer
* @param args.runUnitType 上游 run-unit 类型，默认 `agent_loop`（主推理路径）。
*   视觉桥调用官方 `image_understanding` 工具时必须传 `tool_call`。
*/
function buildInferHeaders(args) {
	const { credential, body } = args;
	const token = credential.token;
	if (token === void 0 || token === "") throw new Error("teleagent: 缺少 X-Token，请先登录");
	const installId = credential.install_id ?? "";
	if (installId === "") throw new Error("teleagent: 缺少 installId（登录凭据不完整）");
	const tsSec = Math.floor(Date.now() / 1e3);
	const nonce = randomUUID();
	const signature = computeSignature({
		token,
		installId,
		tsSec,
		nonce,
		body,
		method: args.method,
		signPath: args.signPath
	});
	const sessionId = currentSessionId();
	const headers = {
		"accept": "text/event-stream",
		"authorization": `Bearer ${CHANNEL_API_KEY}`,
		"cache-control": "no-cache",
		"content-type": "application/json",
		"user-agent": credential.userAgent ?? "super-agent/1.0",
		"x-app-version": credential.appVersion ?? "2.5.0",
		"x-message-id": trackingId("msg"),
		"x-request-id": uuidv7(),
		"x-route-target": ROUTE_TARGET,
		"x-session-id": sessionId,
		"x-superagent-nonce": nonce,
		"x-superagent-sign-version": "v1",
		"x-superagent-signature": signature,
		"x-superagent-timestamp": String(tsSec),
		"x-teleai-client-type": "desktop",
		"x-teleai-root-session-id": sessionId,
		"x-teleai-run-unit-type": args.runUnitType ?? "agent_loop",
		"x-teleai-upstream-request-id": randomUUID(),
		"x-token": token
	};
	if (credential.device_id !== void 0) headers["x-superagent-device-id"] = credential.device_id;
	if (installId !== "") headers["x-superagent-install-id"] = installId;
	const cookie = cookieHeaderValue(credential.cookies);
	if (cookie !== void 0) headers["cookie"] = cookie;
	const proxyAuth = proxyAuthorizationValue();
	if (proxyAuth !== void 0) headers["proxy-authorization"] = proxyAuth;
	return headers;
}
/** 业务端点头（user_info / 积分 / 签到）—— 只带 X-Token，**不签名**。 */
function buildBusinessHeaders(credential) {
	const headers = {
		"accept": "application/json",
		"x-token": credential.token,
		"x-app-version": APP_VERSION,
		"x-superagent-timestamp": String(Math.floor(Date.now() / 1e3)),
		"x-superagent-nonce": randomUUID(),
		"x-route-target": ROUTE_TARGET,
		"user-agent": USER_AGENT
	};
	if (credential.device_id !== void 0) headers["x-superagent-device-id"] = credential.device_id;
	if (credential.install_id !== void 0) headers["x-superagent-install-id"] = credential.install_id;
	return headers;
}
/** 本地 TLS 指纹代理地址；由 proxy-manager 在插件启动时注入，空串 = 直连。 */
let proxyBaseUrl = process.env.TELEAGENT_PROXY_URL ?? "";
/**
* 注入运行期代理地址（index.ts 在代理就绪后调用）。
*
* 不用模块级常量：代理是**异步**拉起的，模块加载时还不知道它能否起来。
*/
function setProxyBaseUrl(url) {
	proxyBaseUrl = url;
}
/** 当前生效的推理出口（代理或直连）。 */
function inferUpstreamUrl() {
	return proxyBaseUrl !== "" ? proxyBaseUrl + "/superCowork/sapi/api/v1/chat/completions" : API_BASE + INFER_PATH;
}
const PROXY_USER = process.env.TELEAGENT_PROXY_PROFILE ?? "john-ua_chrome";
const PROXY_PASS = process.env.TELEAGENT_PROXY_PASS ?? "secret";
/** 经代理时的 Proxy-Authorization 头值（Basic，标签+密码）。 */
function proxyAuthorizationValue() {
	if (proxyBaseUrl === "") return void 0;
	return "Basic " + Buffer.from(`${PROXY_USER}:${PROXY_PASS}`).toString("base64");
}
// src/proxy-manager.ts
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
/** 从插件安装位置推导 `tls-proxy/bin` 目录（与 lib/ 同级）。 */
function candidateExePaths() {
	const explicit = process.env.TELEAGENT_PROXY_EXE;
	if (explicit !== void 0 && explicit !== "") return [explicit];
	const here = dirname(fileURLToPath(import.meta.url));
	return [resolve(here, ".."), resolve(here)].map((root) => join(root, "tls-proxy", "bin", "teleagent-tls-proxy.exe"));
}
/** 端口是否已有进程在监听（连接成功即认为已被占用/可用）。 */
async function probePort(port, host = "127.0.0.1", timeoutMs = 1e3) {
	return new Promise((done) => {
		const socket = connect({
			port,
			host
		});
		let settled = false;
		const finish = (ok) => {
			if (settled) return;
			settled = true;
			socket.removeAllListeners();
			socket.destroy();
			done(ok);
		};
		socket.setTimeout(timeoutMs);
		socket.once("connect", () => finish(true));
		socket.once("timeout", () => finish(false));
		socket.once("error", () => finish(false));
	});
}
/** 直连时的推理出口（未注入代理时 `inferUpstreamUrl()` 返回的就是它）。 */
const DIRECT_INFER_URL = API_BASE + INFER_PATH;
/** 外部代理不可达时的针对性建议。 */
const EXTERNAL_UNREACHABLE_HINT = "确认 TELEAGENT_PROXY_URL 指向的指纹代理已启动、端口可连通；该地址恢复可达后无需重启 DSH。";
/** 拉起后等端口就绪的总时长上限。 */
const START_TIMEOUT_MS = 1e4;
/** 就绪轮询间隔（代理没实现 `/health`，只能反复试 connect）。 */
const START_POLL_MS = 300;
/** 脱掉 URL 里的 user:pass —— 卡片是给人看的，不能回显凭据。 */
function stripUserinfo(raw) {
	let parsed;
	try {
		parsed = new URL(raw);
	} catch {
		parsed = void 0;
	}
	if (parsed !== void 0 && parsed.origin !== "null") return parsed.origin;
	return raw.replace(/^.*@/, "").replace(/^\/\//, "").replace(/\?.*$/, "");
}
/**
* 解析代理配置；（懒加载后）**不再**在启动时拉起进程。
*
* @returns 代理描述。⚠ `available=false` **不**意味着调用方应降级直连 ——
*   本插件没有回退直连的路径（见文件头注释）。`index.ts` 只在 `available=true`
*   时注入地址；懒加载路径由 `ensure()` 成功时自己注入。
*/
async function startManagedProxy(logger) {
	const externalUrl = process.env.TELEAGENT_PROXY_URL ?? "";
	const explicitExe = process.env.TELEAGENT_PROXY_EXE ?? "";
	const port = Number(process.env.TELEAGENT_PROXY_PORT ?? 45678);
	const localBaseUrl = `http://127.0.0.1:${port}`;
	/**
	* 走的是哪条路、以及失败时「为什么」。
	*
	* 这些只能在这里记：进程被 stop 掉之后，探测端已经无法还原当初的降级原因。
	*/
	let mode = "none";
	/**
	* 失败原因（按发生顺序累积）。
	*
	* 本地 exe 与外部代理都失败过时两条都留下，否则用户会以为只要修外部 URL 就行。
	*/
	const failures = [];
	/** 实际注入 sign 的地址 —— 外部代理可能带 basic auth，不能脱敏 */
	let baseUrl = "";
	/**
	* 启动期快照：代理在 DSH 启动那一刻是否**已经**就绪。
	*
	* 只有两种情形为真 —— 复用端口上已有的监听、外部代理此刻可达。自带 exe 走的
	* 是懒加载，启动期一律为假（这正是本改动要的效果：不用就不占 165 MB）。
	*/
	let startAvailable = false;
	/** 子进程句柄：probe() 靠它判断进程是否还活着；只有插件自己拉起的才会有值 */
	let child;
	/** 启动期找到的 exe 路径。懒加载要把它存到 `ensure()` 真正 spawn 的时刻 */
	let exePath;
	/** 外部 URL 是否已解析过（避免重复解析与重复记录失败原因） */
	let externalParsed = false;
	/** 外部 URL 的地址本身是否可用（协议受支持、不含凭据） */
	let externalUsable = false;
	let externalHost = "127.0.0.1";
	let externalPort = 80;
	/** 外部代理的展示地址（已脱掉 userinfo）；空串 = 没有可用的外部 URL */
	let externalDisplay = "";
	/**
	* 外部代理地址是否**本身可用、只是暂时没启动**（这类可以在 probe() 里翻身）。
	*
	* 只有「地址合法 + 协议受支持 + 不含凭据 + 端口暂时不通」才置真。
	* 凭据/非法协议/不支持协议都是地址本身的属性，起来也没用，必须让它保持 false ——
	* 否则 probe() 会在端口一通时翻成 available:true，卡片显示绿色对勾而请求全部抛错。
	*/
	let externalRecoverable = false;
	/** 此刻是否有 `ensure()` 正在拉起代理 —— `probe()` 要能显示「启动中」 */
	let starting = false;
	/** 已确认就绪且地址已注入 sign.ts —— `ensure()` 的快速短路标志 */
	let ready = false;
	/** 最近一次拉起失败的原因，供 `probe()` 显示「启动失败」 */
	let startFailure;
	/**
	* in-flight 的拉起动作：并发 `ensure()` 共用同一个 Promise。
	*
	* 这是 AC7 的全部实现 —— 没有它，两个同时到达的请求会各自 spawn 一个 exe，
	* 第二个必然因端口被占而失败。
	*/
	let inFlight;
	const failureText = () => failures.map((f) => f.reason).join("；");
	const failureHint = () => {
		const hints = failures.map((f) => f.hint).filter((h) => h !== void 0).map((h) => h.replace(/[。；;.\s]+$/, ""));
		return hints.length === 0 ? void 0 : hints.join("；");
	};
	const pushFailure = (failure) => {
		if (failures.some((f) => f.reason === failure.reason)) return;
		failures.push(failure);
	};
	/**
	* 此刻请求**实际**会发往的代理基地址；真直连时返回 undefined。
	*
	* 判断依据只能是 sign.ts 的 `inferUpstreamUrl()`，不能按上面的分支去猜：
	* `proxyBaseUrl` 只在 index.ts 见到 `available === true`（或 `ensure()` 成功后
	* 自己）被注入，全仓没有回退直连的路径。所以「exe 崩了 / 外部代理不可达」时
	* 请求会发往一个死地址并全部失败，而不是直连；照分支猜就会写出与实际出口相反的
	* 「当前直连上游」。
	*/
	const activeProxyBaseUrl = () => {
		const actual = inferUpstreamUrl();
		if (actual === DIRECT_INFER_URL) return void 0;
		return actual.endsWith("/superCowork/sapi/api/v1/chat/completions") ? actual.slice(0, -41) : actual;
	};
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
	const canRaise = () => {
		if (explicitExe !== "" && !existsSync(explicitExe)) return false;
		if (startFailure !== void 0) return !/spawn 失败|未找到指纹代理程序|协议不受支持|不是合法 URL|带账号密码/.test(startFailure.reason);
		return mode === "local" || mode === "external" || externalUrl !== "";
	};
	const degraded = (reason, hint) => {
		const via = activeProxyBaseUrl();
		return {
			available: false,
			baseUrl: "",
			detail: via === void 0 ? `${reason}，当前直连上游（TLS/H2 指纹不伪装，平台可据此识别为非官方客户端）` : `${reason}，上游请求仍发往 ${stripUserinfo(via)}，将全部失败（无回退直连）`,
			...hint === void 0 ? {} : { hint },
			starter: canRaise()
		};
	};
	/**
	* 「配了代理但没就绪」的不可用状态：请求会**被拒绝**，而不是直连。
	*
	* 不能复用 `degraded()`：它会说「当前直连上游」，但懒加载失败后 `shim.ts` 根本
	* 不会把请求发出去。文案必须与实际行为一致，否则用户会以为自己只是「没伪装」
	* 而其实一条请求都没通。
	*/
	const refused = (reason, hint) => ({
		available: false,
		baseUrl: "",
		detail: `${reason}；在代理就绪前，模型请求会被直接拒绝（不会直连上游，避免 TLS 指纹裸露）`,
		...hint === void 0 ? {} : { hint },
		starter: canRaise()
	});
	/**
	* 解析并校验外部 `TELEAGENT_PROXY_URL`（不探测端口，无副作用）。
	*
	* @returns 地址本身是否可用（协议受支持、不含凭据）。失败原因只记录一次。
	*/
	const loadExternalConfig = () => {
		if (externalParsed) return externalUsable;
		externalParsed = true;
		let parsed;
		try {
			parsed = new URL(externalUrl);
		} catch {
			logger.warn(`dsh-teleagent-connect: TELEAGENT_PROXY_URL 不是合法 URL：${stripUserinfo(externalUrl)}`);
			pushFailure({
				reason: "TELEAGENT_PROXY_URL 不是合法 URL",
				hint: `TELEAGENT_PROXY_URL 需带协议头（http:// 或 https://），当前值：${stripUserinfo(externalUrl)}`
			});
			return false;
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:" || parsed.origin === "null") {
			logger.warn(`dsh-teleagent-connect: TELEAGENT_PROXY_URL 协议不受支持（${parsed.protocol}）：${stripUserinfo(externalUrl)}`);
			pushFailure({
				reason: "TELEAGENT_PROXY_URL 的协议不受支持",
				hint: `TELEAGENT_PROXY_URL 需带协议头（http:// 或 https://）且只支持 http(s)，当前值：${stripUserinfo(externalUrl)}`
			});
			return false;
		}
		externalHost = parsed.hostname === "" ? "127.0.0.1" : parsed.hostname;
		externalPort = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
		externalDisplay = parsed.origin;
		if (parsed.username !== "" || parsed.password !== "") {
			logger.warn("dsh-teleagent-connect: TELEAGENT_PROXY_URL 含 user:pass，无法用于推理请求");
			pushFailure({
				reason: `外部代理地址里带账号密码（${externalDisplay}），这类地址无法用于推理请求`,
				hint: "把凭据从 TELEAGENT_PROXY_URL 里去掉（改用代理自身的 IP 白名单或本机免鉴权）。"
			});
			return false;
		}
		externalUsable = true;
		return true;
	};
	/** 外部代理的注入地址（去掉尾部斜杠，避免拼出 `//superCowork`）。 */
	const externalBaseUrl = () => externalUrl.replace(/\/$/, "");
	/** 探一次外部代理并据此定 mode/baseUrl；返回是否可用。 */
	const tryExternal = async () => {
		if (externalUrl === "" || !loadExternalConfig()) return false;
		if (!await probePort(externalPort, externalHost)) return false;
		mode = "external";
		baseUrl = externalBaseUrl();
		logger.info(`dsh-teleagent-connect: 使用外部代理 ${externalDisplay}`);
		return true;
	};
	/**
	* 真正拉起本地 exe 并等端口就绪；失败抛错（原因已记录在 `startFailure`）。
	*
	* 只由 `ensure()` 调用 —— 启动期绝不走到这里（AC1）。
	*/
	const raiseLocal = async () => {
		if (await probePort(port)) {
			baseUrl = localBaseUrl;
			logger.info(`dsh-teleagent-connect: 端口 ${port} 已有代理在监听，直接复用`);
			return;
		}
		if (child !== void 0 && child.exitCode === null && child.signalCode === null) {
			startFailure = {
				reason: `指纹代理进程在运行但端口 ${port} 不可连接`,
				hint: "确认 teleagent-tls-proxy.exe 没有被安全软件挂起；重启 DSH 可重新拉起。"
			};
			throw new Error(startFailure.reason);
		}
		if (exePath === void 0 || !existsSync(exePath)) {
			startFailure = {
				reason: "未找到指纹代理程序（tls-proxy/bin/teleagent-tls-proxy.exe）",
				hint: "把 teleagent-tls-proxy.exe 放到插件的 tls-proxy/bin/ 目录，或检查 TELEAGENT_PROXY_EXE。"
			};
			throw new Error(startFailure.reason);
		}
		const spawned = spawnProxy(exePath, port, logger);
		if (spawned === void 0) {
			startFailure = {
				reason: "指纹代理无法启动（spawn 失败：exe 损坏或无执行权限）",
				hint: "替换为完整可用的 teleagent-tls-proxy.exe，并确认它有执行权限。"
			};
			throw new Error(startFailure.reason);
		}
		child = spawned;
		const deadline = Date.now() + START_TIMEOUT_MS;
		while (Date.now() < deadline) {
			if (await probePort(port)) {
				baseUrl = localBaseUrl;
				startFailure = void 0;
				logger.info(`dsh-teleagent-connect: 指纹代理已启动 → ${localBaseUrl}`);
				return;
			}
			if (spawned.exitCode !== null || spawned.signalCode !== null) break;
			await new Promise((r) => setTimeout(r, START_POLL_MS));
		}
		logger.warn("dsh-teleagent-connect: 指纹代理未能在 10s 内就绪");
		await stopChild(spawned, logger);
		if (child === spawned) child = void 0;
		startFailure = {
			reason: "指纹代理启动后 10 秒内未监听端口（可能被安全软件拦截或 exe 版本不匹配）",
			hint: "检查 teleagent-tls-proxy.exe 是否被安全软件拦截、版本是否与插件匹配。"
		};
		throw new Error(startFailure.reason);
	};
	/** 子进程是否还活着；`undefined` = 没有插件拉起的子进程（复用监听或从未拉起）。 */
	const childAlive = () => child === void 0 ? void 0 : child.exitCode === null && child.signalCode === null;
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
	const stillReady = async () => {
		if (!ready) return false;
		const alive = childAlive();
		if (alive !== void 0) return alive;
		if (mode === "local") return probePort(port);
		if (mode === "external") return probePort(externalPort, externalHost);
		if (externalUrl !== "") return probePort(externalPort, externalHost);
		return true;
	};
	/**
	* 懒加载入口（AC3 / AC7）。
	*
	* 去重靠 `inFlight`：并发调用共享同一个 Promise，只有第一个真正 spawn。
	* 失败时它会被清空，所以下一次请求（或卡片按钮）能重试；成功后靠 `ready` 短路。
	*/
	const ensure = () => {
		if (inFlight !== void 0) return inFlight;
		const pending = (async () => {
			if (await stillReady()) return;
			ready = false;
			starting = true;
			try {
				if (mode === "local") {
					await raiseLocal();
					setProxyBaseUrl(baseUrl);
					ready = true;
					return;
				}
				if (mode === "external") {
					if (!await probePort(externalPort, externalHost)) throw new Error(`外部指纹代理 ${externalDisplay}（TELEAGENT_PROXY_URL）不可达`);
					setProxyBaseUrl(baseUrl);
					ready = true;
					return;
				}
				if (externalUrl !== "" && await tryExternal()) {
					setProxyBaseUrl(baseUrl);
					ready = true;
					return;
				}
				if (explicitExe === "" && externalUrl === "") {
					ready = true;
					return;
				}
				throw new Error(failureText() === "" ? "指纹代理不可用" : failureText());
			} catch (error) {
				if (mode === "local" && externalUrl !== "" && await tryExternal()) {
					setProxyBaseUrl(baseUrl);
					ready = true;
					return;
				}
				if (startFailure !== void 0) pushFailure(startFailure);
				throw error instanceof Error ? error : new Error(String(error));
			} finally {
				starting = false;
			}
		})();
		inFlight = pending;
		const clear = () => {
			if (inFlight === pending) inFlight = void 0;
		};
		pending.then(clear, clear);
		return pending;
	};
	/** 探测此刻的真实状态；见 `ManagedProxy.probe` 的说明。 */
	const probe = async () => {
		if (starting) return {
			available: false,
			baseUrl: "",
			detail: "指纹代理启动中…",
			hint: "首次拉起最多等 10 秒；长时间停在这里说明 exe 没起来，检查是否被安全软件拦截。",
			lazy: true,
			starter: false
		};
		if (mode === "none") {
			if (externalRecoverable && loadExternalConfig() && await probePort(externalPort, externalHost)) return {
				available: true,
				baseUrl: externalDisplay,
				detail: `外部指纹代理 ${externalDisplay} 已恢复`
			};
			if (explicitExe !== "" || externalUrl !== "") return refused(failureText() === "" ? "指纹代理不可用" : failureText(), failureHint());
			return degraded(failureText() === "" ? "指纹代理未启用" : failureText(), failureHint());
		}
		if (mode === "external") return await probePort(externalPort, externalHost) ? {
			available: true,
			baseUrl: externalDisplay,
			detail: `外部指纹代理 ${externalDisplay} 正常`
		} : degraded(`外部代理 ${externalDisplay}（TELEAGENT_PROXY_URL）此刻不可达`, EXTERNAL_UNREACHABLE_HINT);
		let alreadyExited;
		if (child !== void 0) {
			const exit = child.exitCode !== null ? `code=${child.exitCode}` : child.signalCode !== null ? `信号 ${child.signalCode}` : "";
			if (exit !== "") alreadyExited = exit;
		}
		if (alreadyExited !== void 0) return await probePort(port) ? {
			available: true,
			baseUrl: localBaseUrl,
			detail: `指纹代理进程已退出（${alreadyExited}），但 ${port} 端口上另有监听`,
			hint: "该监听不是插件拉起的（可能是你手动重启的 exe，也可能是别的程序），DSH 退出时不会清理它。"
		} : degraded(`指纹代理进程已退出（${alreadyExited}）`, "点「立即拉起」或下一次调用模型会重新拉起 teleagent-tls-proxy.exe；若反复退出，检查它是否被安全软件拦截。");
		if (await probePort(port)) {
			if (!(activeProxyBaseUrl() !== void 0)) return {
				available: false,
				baseUrl: "",
				detail: `${port} 端口有代理在监听，但当前请求尚未经过它（仍走直连上游）`,
				hint: "发一条消息或点「立即拉起」即可接入这个代理。",
				lazy: true,
				starter: true
			};
			return child === void 0 ? {
				available: true,
				baseUrl: localBaseUrl,
				detail: `指纹代理运行中（${localBaseUrl}），但该进程不是插件拉起的`,
				hint: "这是端口上已有的监听（可能是你手动起的 exe，也可能是别的程序），DSH 退出时不会清理它。"
			} : {
				available: true,
				baseUrl: localBaseUrl,
				detail: `指纹代理运行中（${localBaseUrl}）`
			};
		}
		if (child !== void 0) return {
			available: false,
			baseUrl: "",
			detail: `指纹代理进程在运行但端口 ${port} 不可连接，请求会全部失败`,
			hint: "确认 teleagent-tls-proxy.exe 没有被安全软件挂起；重启 DSH 可重新拉起。"
		};
		if (startFailure !== void 0) return refused(`指纹代理启动失败（${startFailure.reason}）`, startFailure.hint);
		return {
			available: false,
			baseUrl: "",
			detail: `指纹代理未启动（首次调用 TeleAgent 模型时自动拉起）`,
			hint: "代理就绪前模型请求会等它就绪（最多 10 秒）；也可以点「立即拉起」现在启动。",
			lazy: true,
			starter: true
		};
	};
	/** 停止代理：只杀插件自己拉起的子进程（AC8）。 */
	const stop = async () => {
		const active = child;
		if (active === void 0) return;
		child = void 0;
		ready = false;
		await stopChild(active, logger);
	};
	/**
	* 构造 `ManagedProxy`。
	*
	* ⚠ `baseUrl` 必须是 getter：懒加载下它要到 `ensure()` 成功那一刻才有值，而
	*   `ManagedProxy` 早在启动期就返回给调用方了。做成普通字段会让调用方永远读到
	*   创建时的空串。`available` 相反，它就是启动期快照，用普通字段。
	*/
	const makeProxy = () => ({
		available: startAvailable,
		get baseUrl() {
			return baseUrl;
		},
		stop,
		probe,
		ensure
	});
	const exe = candidateExePaths().find((p) => existsSync(p));
	exePath = exe;
	if (exe !== void 0) {
		mode = "local";
		if (await probePort(port)) {
			logger.info(`dsh-teleagent-connect: 端口 ${port} 已有代理在监听，直接复用（不是插件拉起的）`);
			baseUrl = localBaseUrl;
			ready = true;
			startAvailable = true;
			return makeProxy();
		}
		logger.info(`dsh-teleagent-connect: 指纹代理待命，首次调用 TeleAgent 模型时拉起 → ${localBaseUrl}`);
		return makeProxy();
	}
	if (externalUrl !== "") {
		if (await tryExternal()) {
			ready = true;
			startAvailable = true;
			return makeProxy();
		}
		if (loadExternalConfig()) {
			externalRecoverable = true;
			logger.warn(`dsh-teleagent-connect: TELEAGENT_PROXY_URL=${externalDisplay} 不可达（无回退直连，请求会全部失败）`);
			pushFailure({
				reason: `外部代理 ${externalDisplay}（TELEAGENT_PROXY_URL）不可达`,
				hint: EXTERNAL_UNREACHABLE_HINT
			});
		}
		return makeProxy();
	}
	if (explicitExe !== "") {
		logger.warn(`dsh-teleagent-connect: TELEAGENT_PROXY_EXE 指向的程序不存在：${explicitExe}`);
		pushFailure({
			reason: `TELEAGENT_PROXY_EXE 指向的程序不存在（${explicitExe}）`,
			hint: "检查 TELEAGENT_PROXY_EXE 路径；不设它则使用插件自带的 tls-proxy/bin/teleagent-tls-proxy.exe。"
		});
		return makeProxy();
	}
	logger.info("dsh-teleagent-connect: 未找到指纹代理 exe（tls-proxy/bin/teleagent-tls-proxy.exe），本次直连上游（TLS 指纹不伪装）");
	pushFailure({ reason: "未找到指纹代理程序（tls-proxy/bin/teleagent-tls-proxy.exe）" });
	return makeProxy();
}
/** 拉起代理进程；失败返回 undefined。 */
function spawnProxy(exe, port, logger) {
	try {
		const child = spawn(exe, [], {
			env: {
				...process.env,
				LISTEN_ADDR: `127.0.0.1:${port}`
			},
			stdio: [
				"ignore",
				"pipe",
				"pipe"
			],
			windowsHide: true
		});
		child.stdout?.on("data", (chunk) => {
			const line = chunk.toString("utf8").trim();
			if (line !== "") logger.info(`[tls-proxy] ${line}`);
		});
		child.stderr?.on("data", (chunk) => {
			const line = chunk.toString("utf8").trim();
			if (line !== "") logger.warn(`[tls-proxy] ${line}`);
		});
		child.on("exit", (code, signal) => {
			logger.info(`dsh-teleagent-connect: 指纹代理退出 code=${code} signal=${signal}`);
		});
		child.on("error", (error) => {
			logger.error("dsh-teleagent-connect: 指纹代理启动失败", error);
		});
		return child;
	} catch (error) {
		logger.error("dsh-teleagent-connect: 无法 spawn 指纹代理", error);
		return;
	}
}
/**
* 优雅停止子进程：先 SIGTERM，5s 内不退则 SIGKILL。
*
* ⚠ `child.once('exit')` 在进程**已经退出后**注册会永远等不到事件（Node 的
*   ChildProcess 只在退出那一刻发一次），所以先复查 exitCode，并在 race 里
*   同时监听 poll ——否则每次关闭 DSH 都要白等 5 秒。
*/
async function stopChild(child, logger) {
	if (child.exitCode !== null || child.killed) return;
	try {
		const exitedPromise = new Promise((done) => {
			if (child.exitCode !== null) {
				done(true);
				return;
			}
			child.once("exit", () => done(true));
		});
		child.kill();
		if (!await Promise.race([exitedPromise, new Promise((done) => setTimeout(() => done(child.exitCode !== null), 5e3))])) {
			child.kill("SIGKILL");
			logger.warn("dsh-teleagent-connect: 指纹代理未响应 SIGTERM，已强杀");
		}
	} catch (error) {
		logger.warn("dsh-teleagent-connect: 停止指纹代理失败", error);
	}
}
// src/auth.ts
/** DSH 数据目录。 */
function dshHome() {
	return process.env.DSH_HOME ?? join(homedir(), ".dsh");
}
/** 凭据文件路径。 */
function teleagentAuthPath() {
	return join(dshHome(), ".teleagent-auth.json");
}
/**
* 从 `<tenant>:<JWT>` 里解出 exp（unix 秒）。
* 解不动（非 JWT / 无 exp）时返回 undefined —— 绝不编造过期时间。
*/
function tokenExpiresAtMs(token) {
	try {
		const payload = (token.includes(":") ? token.split(":").slice(1).join(":") : token).split(".")[1];
		if (payload === void 0 || payload === "") return void 0;
		const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
		const exp = Number(json.exp);
		return Number.isFinite(exp) && exp > 0 ? exp * 1e3 : void 0;
	} catch {
		return;
	}
}
var TeleAgentAuthStore = class {
	path;
	#cache;
	#loaded = false;
	constructor(path = teleagentAuthPath()) {
		this.path = path;
	}
	/** 读一次并缓存；损坏或不存在返回 undefined */
	async load() {
		if (this.#loaded) return this.#cache;
		this.#loaded = true;
		try {
			const raw = await readFile(this.path, "utf8");
			const parsed = JSON.parse(raw);
			const ok = typeof parsed.token === "string" && parsed.token !== "" && typeof parsed.device_id === "string" && parsed.device_id !== "" && typeof parsed.install_id === "string" && parsed.install_id !== "";
			this.#cache = ok ? parsed : void 0;
		} catch {
			this.#cache = void 0;
		}
		return this.#cache;
	}
	/** 同步取缓存 —— 已经在 `load()` 之后调用时用。 */
	peek() {
		return this.#cache;
	}
	async save(credential) {
		const doc = {
			...credential,
			savedAt: Date.now()
		};
		await mkdir(dirname(this.path), { recursive: true });
		await writeFile(this.path, JSON.stringify(doc, null, 2), {
			encoding: "utf8",
			mode: 384
		});
		await chmod(this.path, 384).catch(() => {});
		this.#cache = doc;
		this.#loaded = true;
	}
	/** 合并更新 —— 只给新字段会覆盖掉旧字段，所以必须展开。 */
	async patch(fields) {
		const current = await this.load();
		if (current === void 0) return void 0;
		const next = {
			...current,
			...fields,
			savedAt: Date.now()
		};
		await this.save(next);
		return next;
	}
	async clear() {
		await rm(this.path, { force: true });
		this.#cache = void 0;
		this.#loaded = true;
	}
};
/** 设备标识文件路径。 */
function teleagentIdsPath() {
	return join(dshHome(), ".teleagent-ids.json");
}
/** 读持久化的设备标识；不存在/损坏返回 undefined。 */
async function loadClientIds() {
	try {
		const raw = JSON.parse(await readFile(teleagentIdsPath(), "utf8"));
		if (typeof raw.device_id === "string" && raw.device_id !== "" && typeof raw.install_id === "string" && raw.install_id !== "") return raw;
	} catch {}
}
/** 固化设备标识（登录验证通过后调用）。 */
async function saveClientIds(ids) {
	await mkdir(dirname(teleagentIdsPath()), { recursive: true });
	await writeFile(teleagentIdsPath(), JSON.stringify(ids, null, 2), {
		encoding: "utf8",
		mode: 384
	});
	await chmod(teleagentIdsPath(), 384).catch(() => {});
}
// src/model-store.ts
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
/** 模型禁用清单文件。 */
function teleagentModelsPath() {
	return join(dshHome(), ".teleagent-models.json");
}
/** 原子写一个 JSON 文件（0600）。 */
async function writeJsonAtomic(path, value) {
	await mkdir(dirname(path), { recursive: true });
	const body = JSON.stringify(value, null, 2);
	const tmp = `${path}.${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`;
	try {
		await writeFile(tmp, body, { mode: 384 });
		await chmod(tmp, 384).catch(() => {});
		await rename(tmp, path);
	} catch (error) {
		await unlink(tmp).catch(() => {});
		throw error;
	}
}
/** 去掉非字符串与空串，并按首次出现顺序去重。 */
function sanitize(ids) {
	if (!Array.isArray(ids)) return [];
	return [...new Set(ids.filter((id) => typeof id === "string" && id !== ""))];
}
/**
* 模型禁用清单（黑名单）。
*
* `blocked()` 必须同步返回：adapter 每次出网前同步过滤。
*/
var TeleAgentModelStore = class {
	path;
	cached = [];
	loaded = false;
	writeChain = Promise.resolve();
	constructor(path = teleagentModelsPath()) {
		this.path = path;
	}
	/** 读一次盘填进内存。 */
	async load() {
		if (this.loaded) return this.cached;
		let next;
		try {
			next = sanitize(JSON.parse(await readFile(this.path, "utf8")).disabledModels);
		} catch {
			next = [];
		}
		if (!this.loaded) {
			this.cached = next;
			this.loaded = true;
		}
		return this.cached;
	}
	/** 同步版 {@link load}。必须在 `apply()` 里就调用（理由同 marvis 插件）。 */
	loadSync() {
		if (this.loaded) return this.cached;
		let next;
		try {
			next = sanitize(JSON.parse(readFileSync(this.path, "utf8")).disabledModels);
		} catch {
			next = [];
		}
		this.cached = next;
		this.loaded = true;
		return this.cached;
	}
	/** 内存里的当前禁用清单（同步）。 */
	blocked() {
		return this.cached;
	}
	/** 按调用顺序落盘；仅把成功的写入发布到内存。 */
	async save(ids) {
		const next = sanitize(ids);
		const body = {
			version: 1,
			disabledModels: next
		};
		const run = this.writeChain.then(async () => {
			await writeJsonAtomic(this.path, body);
			this.cached = next;
			this.loaded = true;
		});
		this.writeChain = run.catch(() => {});
		await run;
	}
};
// src/upstream.ts
/**
* 业务接口：账号信息、积分余额、签到。
*
* 这些端点**只带 X-Token，不签名**（实测 GET 请求连签名头都没有）。
*
* ⚠ 端点形状全部为 2026-11-26 网页版实测（v3 改版后与
*   alvinhuang0509-design/dsh-connect-teleagent 文档里的 v2 形状不同）：
*
*   - 余额：`GET /user/portal/companyStore/userCenter`
*     `data.current_points_balance`（字符串「10521.11」）+ `plan_display_name`
*     + `activities[]`（name / remaining_activity_points / total_activity_points / expire_days）
*   - 签到状态：`GET /user/portal/companyStore/v3/checkDayTask`
*     `data.activity_data[]` 里 `action_type === "api"` 且 `jump_url` 含
*     `checkTask?type=daily_login` 的条目：`action_text`（「今日已领」）、
*     `action_status`（`completed` = 已领）
*   - 领取动作：`GET /user/portal/companyStore/checkTask?type=daily_login`
*     （是 **GET**；已领过返回 `{"code":200,"data":[]}`）
*
* @module dsh-teleagent-connect/upstream
*/
/**
* 验证 token 并取账号信息。
*
* 返回 undefined 表示 token 无效/已过期 —— 调用方据此决定是否接受粘贴的 token。
*/
async function fetchUserInfo(credential, opts = {}) {
	let res;
	try {
		res = await fetch(API_BASE + USER_INFO_PATH, {
			headers: buildBusinessHeaders(credential),
			signal: opts.signal ?? AbortSignal.timeout(15e3)
		});
	} catch {
		return;
	}
	if (!res.ok) return void 0;
	let json;
	try {
		json = await res.json();
	} catch {
		return;
	}
	const data = json.data;
	const accountId = data?.accountId ?? data?.userId;
	if (typeof accountId !== "string" || accountId === "") return void 0;
	return {
		accountId,
		accountName: String(data?.accountName ?? data?.userName ?? accountId),
		...typeof data?.phone === "string" && data.phone !== "" ? { phone: data.phone } : {}
	};
}
function toNumber(value) {
	const n = Number(value);
	return Number.isFinite(n) ? n : void 0;
}
/**
* 读积分余额。注意：不存在 `/user/portal/credits/balance`（那是 MuseWork 的
* 形状，实测 404）—— 余额在 `userCenter` 的 `current_points_balance` 里。
*/
async function fetchBalance(credential, opts = {}) {
	let res;
	try {
		res = await fetch(API_BASE + USER_CENTER_PATH, {
			headers: buildBusinessHeaders(credential),
			signal: opts.signal ?? AbortSignal.timeout(15e3)
		});
	} catch {
		return;
	}
	if (!res.ok) return void 0;
	let json;
	try {
		json = await res.json();
	} catch {
		return;
	}
	const data = json.data;
	if (data === void 0 || typeof data !== "object") return void 0;
	const activities = [];
	if (Array.isArray(data.activities)) for (const row of data.activities) {
		if (typeof row.name !== "string") continue;
		activities.push({
			name: row.name,
			remaining: toNumber(row.remaining_activity_points),
			total: toNumber(row.total_activity_points),
			expireDays: toNumber(row.expire_days)
		});
	}
	return {
		balance: toNumber(data.current_points_balance),
		...typeof data.plan_display_name === "string" && data.plan_display_name !== "" ? { plan: data.plan_display_name } : {},
		activities
	};
}
/** 从 `activity_data[]` 里找每日签到条目（`action_type:"api"` + checkTask 的 jump_url）。 */
function findSigninEntry(data) {
	const list = data?.activity_data;
	if (!Array.isArray(list)) return void 0;
	return list.find((item) => item.action_type === "api" && typeof item.jump_url === "string" && item.jump_url.includes("checkTask?type=daily_login"));
}
async function fetchCheckinStatus(credential, opts = {}) {
	let res;
	try {
		res = await fetch(API_BASE + DAY_TASK_PATH, {
			headers: buildBusinessHeaders(credential),
			signal: opts.signal ?? AbortSignal.timeout(15e3)
		});
	} catch {
		return;
	}
	if (!res.ok) return void 0;
	let json;
	try {
		json = await res.json();
	} catch {
		return;
	}
	const entry = findSigninEntry(json.data);
	if (entry === void 0) return void 0;
	const out = {};
	if (entry.action_status === "completed") out.claimed = true;
	else if (typeof entry.action_status === "string") out.claimed = false;
	if (typeof entry.action_text === "string" && entry.action_text !== "") out.buttonText = entry.action_text;
	return out;
}
/**
* 领取每日签到积分。
*
* ⚠ 上游这条是 **GET**（`GET checkTask?type=daily_login`），不是 POST。
*   已领过时返回 `{"code":200,"data":[]}`（也是 200，无法从状态码区分）——
*   所以领完后重查面板，以上游 `action_status` 为准。
*/
async function claimDailyCheckin(credential) {
	const res = await fetch(`${API_BASE}${CHECK_TASK_PATH}?type=${DAILY_LOGIN_TYPE}`, {
		headers: buildBusinessHeaders(credential),
		signal: AbortSignal.timeout(15e3)
	});
	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new Error(`领取失败（HTTP ${res.status}）：${text.slice(0, 200)}`);
	}
	const status = await fetchCheckinStatus(credential);
	return {
		claimed: status?.claimed === true,
		...status === void 0 ? {} : { status }
	};
}
/** 今天在 Asia/Shanghai 时区的日期（上游统计按北京时间分日）。 */
function todayCn() {
	return new Intl.DateTimeFormat("sv-SE", {
		timeZone: "Asia/Shanghai",
		year: "numeric",
		month: "2-digit",
		day: "2-digit"
	}).format(/* @__PURE__ */ new Date());
}
async function fetchTodayUsage(credential, opts = {}) {
	const day = todayCn();
	let res;
	try {
		res = await fetch(`${USAGE_SUMMARY_BASE}?startDate=${day}&endDate=${day}`, {
			headers: buildBusinessHeaders(credential),
			signal: opts.signal ?? AbortSignal.timeout(15e3)
		});
	} catch {
		return;
	}
	if (!res.ok) return void 0;
	let json;
	try {
		json = await res.json();
	} catch {
		return;
	}
	const data = json.data;
	if (data === void 0 || typeof data !== "object") return void 0;
	return {
		taskCount: toNumber(data.todayTaskCount),
		callCount: toNumber(data.todayCallCount),
		pointsUsed: toNumber(data.todayPointsUsed),
		pointsAdded: toNumber(data.todayPointsAdded)
	};
}
// src/catalog.ts
/** 卡片/状态路由里的模型视图。 */
function modelView(model, disabled) {
	return {
		id: model.id,
		name: model.name,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		supportsImages: model.supportsImages,
		creditsRate: model.creditsRate,
		disabled
	};
}
// src/web.ts
const TELEAGENT_STATUS_PATH = "/api/teleagent/status";
const TELEAGENT_LOGIN_PATH = "/api/teleagent/login";
const TELEAGENT_LOGOUT_PATH = "/api/teleagent/logout";
const TELEAGENT_WALLET_PATH = "/api/teleagent/wallet";
const TELEAGENT_CLAIM_PATH = "/api/teleagent/claim";
/** 手动拉起指纹代理：代理是懒加载的，这是它的手动入口（与首次请求同一个 `ensure()`）。 */
const TELEAGENT_PROXY_START_PATH = "/api/teleagent/proxy/start";
const BODY_LIMIT = 1048576;
function readJsonBody(req, limit = BODY_LIMIT) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > limit) {
				reject(/* @__PURE__ */ new Error("request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			try {
				const raw = Buffer.concat(chunks).toString("utf8");
				resolve(raw === "" ? {} : JSON.parse(raw));
			} catch (error) {
				reject(error);
			}
		});
		req.on("error", reject);
	});
}
function sendJson$1(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
		"content-length": Buffer.byteLength(payload)
	});
	res.end(payload);
}
/** token 打码：只留前 4 后 4，够用户确认是哪份即可 */
function maskToken(token) {
	if (token === void 0 || token === "") return "";
	return token.length <= 12 ? "…" : `${token.slice(0, 4)}…${token.slice(-4)}`;
}
/**
* 从粘贴内容里提取 X-Token。支持三种形态（懒人友好，按宽松度递进）：
*
*   1. 裸 token（`Em9xR4:eyJ…` 两段点分 JWT）
 *   2. cookie 字符串（`…; x-token=…` 或 `operationToken=…`）
 *   3. 整条 cURL / PowerShell Cookie 脚本
*
 * 优先取 X-Token 请求头或 cookie，其次兼容 operationToken，最后接受裸 token。
* 不把整段 cURL 或 cookie 中其它字段的 JWT 当作 X-Token。
*/
function extractToken(pasted) {
	const shape = String.raw`([A-Za-z0-9_-]{2,}:eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)`;
	const boundary = `(?=$|[\\s;'\"])`;
	const header = new RegExp(`(?:^|[\\s'\"])x-token:[ \\t]*${shape}${boundary}`, "i");
	const cookie = new RegExp(`(?:^|[\\s;'\"])x-token=[ \\t]*${shape}${boundary}`, "i");
	const operationToken = new RegExp(`(?:^|[\\s;'\"])operationToken=[ \\t]*${shape}${boundary}`, "i");
	const powershellCookie = new RegExp(`(?:System\\.Net\\.)?Cookie\\s*\\(\\s*[\"'](?:x-token|operationToken)[\"']\\s*,\\s*[\"']${shape}${boundary}`, "i");
	return header.exec(pasted)?.[1] ?? cookie.exec(pasted)?.[1] ?? operationToken.exec(pasted)?.[1] ?? powershellCookie.exec(pasted)?.[1] ?? new RegExp(`^${shape}$`).exec(pasted.trim())?.[1];
}
/** 解析 cookie 字符串为键值对。 */
function parseCookies(raw) {
	const out = {};
	for (const part of raw.split(";")) {
		const item = part.trim();
		if (item === "") continue;
		const eq = item.indexOf("=");
		if (eq <= 0) continue;
		out[item.slice(0, eq).trim()] = item.slice(eq + 1).trim();
	}
	return out;
}
/** 从任意头部形态里取某个 header 的值（`-H 'name: value'`）。 */
function headerValue(pasted, name) {
	const v = new RegExp(`(?:-H|--header)\\s+["']${name}\\s*:\\s*([^"']*)["']`, "i").exec(pasted)?.[1]?.trim();
	return v === void 0 || v === "" ? void 0 : v;
}
/**
* 从粘贴的整条 cURL 里解析「伪装成官方客户端」所需的全部材料。
*
* 官方客户端每个请求都带一整罐 cookie 与固定 UA/版本号；只带 token 裸调是
* 最简单可识别的自动化特征。这里尽可能把可复制的真实值捞出来。
*/
function extractTraffic(pasted) {
	const out = {};
	const normalized = pasted.trim().replace(/^(?:复制)?cookie(?=\s*:|\s+)/i, "").replace(/^:\s*/, "");
	const cookieMatch = /(?:-b|--cookie)\s+["']([^"']+)["']/i.exec(pasted);
	const isCookieString = /^(?:[-!#$%&'*+.^_`|~0-9A-Za-z]+=[^;\r\n]*)(?:;\s*[-!#$%&'*+.^_`|~0-9A-Za-z]+=[^;\r\n]*)*$/.test(normalized);
	const cookieRaw = cookieMatch?.[1] ?? (pasted.includes("curl ") ? void 0 : isCookieString ? normalized : void 0);
	const cookies = cookieRaw === void 0 ? {} : parseCookies(cookieRaw);
	const powershellCookie = /(?:System\.Net\.)?Cookie\s*\(\s*["']([^"']+)["']\s*,\s*["']([^"']*)["']/gi;
	for (const match of pasted.matchAll(powershellCookie)) cookies[match[1]] = match[2];
	if (Object.keys(cookies).length > 0) out.cookies = cookies;
	out.deviceId = headerValue(pasted, "x-superagent-device-id");
	out.installId = headerValue(pasted, "x-superagent-install-id");
	out.userAgent = headerValue(pasted, "user-agent");
	out.appVersion = headerValue(pasted, "x-app-version");
	for (const key of Object.keys(out)) if (out[key] === void 0) delete out[key];
	return out;
}
function registerTeleAgentRoutes(ctx, options) {
	const { store, settings, proxyState, startProxy, logger } = options;
	const register = (path, method, handler) => ctx.webServer.register({
		kind: "exact",
		path,
		auth: path === TELEAGENT_LOGIN_PATH ? "anonymous" : "required",
		handler: async (req, res) => {
			try {
				if (req.method !== method) {
					res.setHeader("allow", method);
					sendJson$1(res, 405, {
						ok: false,
						error: "method not allowed"
					});
					return;
				}
				await handler(req, res);
			} catch (error) {
				logger?.error("dsh-teleagent-connect: 路由处理失败", { path, error });
				if (!res.headersSent && !res.destroyed) sendJson$1(res, 500, { ok: false, error: "TeleAgent 请求处理失败，请查看 DSH 日志。" });
			}
		}
	});
	ctx.effect(() => {
		let walletCache;
		const WALLET_TTL_MS = 6e4;
		const refreshWalletCache = async (credential) => {
			const [balance, usage] = await Promise.all([fetchBalance(credential).catch(() => void 0), fetchTodayUsage(credential).catch(() => void 0)]);
			walletCache = {
				at: Date.now(),
				...balance === void 0 ? {} : { balance },
				...usage === void 0 ? {} : { usage }
			};
		};
		const disposeStatus = register(TELEAGENT_STATUS_PATH, "GET", async (_req, res) => {
			const credential = await store.load();
			const blocked = settings.blockedIds();
			if (credential !== void 0 && (walletCache === void 0 || Date.now() - walletCache.at > WALLET_TTL_MS)) await refreshWalletCache(credential).catch(() => {});
			const cached = credential === void 0 ? void 0 : walletCache;
			const proxy = proxyState === void 0 ? void 0 : await Promise.resolve().then(() => proxyState()).catch((error) => {
				logger?.warn("dsh-teleagent-connect: 代理状态探测失败", error);
				return {
					available: false,
					baseUrl: "",
					detail: "代理状态探测失败"
				};
			});
			sendJson$1(res, 200, {
				signedIn: credential !== void 0,
				...proxy === void 0 ? {} : { proxy },
				...credential === void 0 ? {} : {
					accountId: credential.accountId,
					accountName: credential.accountName,
					phone: credential.phone,
					token: maskToken(credential.token),
					deviceId: maskToken(credential.device_id),
					installId: maskToken(credential.install_id),
					expiresAt: credential.expiresAt,
					...cached?.balance === void 0 ? {} : { balance: cached.balance },
					...cached?.usage === void 0 ? {} : { usage: cached.usage }
				},
				models: allModels().map((model) => modelView(model, blocked.includes(model.id)))
			});
		});
		const disposeLogin = register(TELEAGENT_LOGIN_PATH, "POST", async (req, res) => {
			const parsed = await readJsonBody(req).catch(() => void 0);
			if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
				sendJson$1(res, 400, {
					ok: false,
					error: "请求体不是合法 JSON 对象或过大"
				});
				return;
			}
			const body = parsed;
			const token = typeof body.token === "string" ? extractToken(body.token) : void 0;
			if (token === void 0) {
				sendJson$1(res, 400, {
					ok: false,
					error: "没找到 token：可以粘贴 ① 裸 X-Token（Em9xR4:eyJ…）② cookie 字符串 ③ Network 里 Copy as cURL 的整条内容 —— 插件会自动提取 x-token。"
				});
				return;
			}
			try {
				if (signingKeyOf(token) === "") throw new Error("empty");
			} catch {
				sendJson$1(res, 400, {
					ok: false,
					error: "token 形状不对：X-Token 应为 `<tenant>:<JWT>`（JWT 含 3 段）。"
				});
				return;
			}
			const traffic = typeof body.token === "string" ? extractTraffic(body.token) : {};
			const prev = await store.load();
			const savedIds = await loadClientIds();
			const reusableIds = prev !== void 0 && prev.accountId !== void 0 ? savedIds : void 0;
			const candidate = {
				token,
				device_id: traffic.deviceId ?? reusableIds?.device_id ?? crypto.randomUUID(),
				install_id: traffic.installId ?? reusableIds?.install_id ?? crypto.randomUUID(),
				...traffic.cookies === void 0 ? {} : { cookies: traffic.cookies },
				...traffic.userAgent === void 0 ? {} : { userAgent: traffic.userAgent },
				...traffic.appVersion === void 0 ? {} : { appVersion: traffic.appVersion }
			};
			const info = await fetchUserInfo(candidate);
			if (info === void 0) {
				sendJson$1(res, 401, {
					ok: false,
					error: "token 无效或已过期（user_info 校验失败）。请在网页版重新登录后复制新的 x-token。"
				});
				return;
			}
			if (prev !== void 0 && prev.accountId !== void 0 && prev.accountId !== info.accountId && traffic.deviceId === void 0) logger?.warn(`dsh-teleagent-connect: 检测到账号切换（${prev?.accountId} → ${info.accountId}），已重新生成设备身份，避免账号关联`);
			await saveClientIds({
				device_id: candidate.device_id,
				install_id: candidate.install_id
			});
			const expiresAt = tokenExpiresAtMs(token);
			await store.save({
				...candidate,
				accountId: info.accountId,
				accountName: info.accountName,
				...info.phone === void 0 ? {} : { phone: info.phone },
				...expiresAt === void 0 ? {} : { expiresAt }
			});
			const cookieCount = Object.keys(candidate.cookies ?? {}).length;
			logger?.info(`dsh-teleagent-connect: 登录成功 ${info.accountName}（${info.accountId}）；已伪装 ${cookieCount} 个 cookie${traffic.deviceId === void 0 ? "，设备 id 为自造" : "，设备 id 取自官方客户端"}`);
			sendJson$1(res, 200, {
				ok: true,
				account: info.accountName,
				...expiresAt === void 0 ? {} : { expiresAt },
				disguised: {
					cookies: cookieCount,
					realDeviceId: traffic.deviceId !== void 0
				}
			});
		});
		const disposeLogout = register(TELEAGENT_LOGOUT_PATH, "POST", async (_req, res) => {
			await store.clear();
			sendJson$1(res, 200, { ok: true });
		});
		const disposeWallet = register(TELEAGENT_WALLET_PATH, "GET", async (_req, res) => {
			const credential = await store.load();
			if (credential === void 0) {
				sendJson$1(res, 400, {
					ok: false,
					error: "尚未登录 TeleAgent"
				});
				return;
			}
			try {
				if (walletCache === void 0 || Date.now() - walletCache.at > WALLET_TTL_MS) await refreshWalletCache(credential).catch(() => {});
				const balance = walletCache?.balance;
				if (balance === void 0) throw new Error("积分余额读取失败");
				const checkin = await fetchCheckinStatus(credential).catch(() => void 0);
				sendJson$1(res, 200, {
					ok: true,
					balance,
					...walletCache?.usage === void 0 ? {} : { usage: walletCache.usage },
					...checkin === void 0 ? {} : { checkin }
				});
			} catch (err) {
				sendJson$1(res, 502, {
					ok: false,
					error: String(err?.message ?? err)
				});
			}
		});
		const disposeClaim = register(TELEAGENT_CLAIM_PATH, "POST", async (req, res) => {
			const credential = await store.load();
			if (credential === void 0) {
				sendJson$1(res, 400, {
					ok: false,
					error: "尚未登录 TeleAgent"
				});
				return;
			}
			try {
				sendJson$1(res, 200, {
					ok: true,
					...await claimDailyCheckin(credential)
				});
			} catch (err) {
				sendJson$1(res, 502, {
					ok: false,
					error: String(err?.message ?? err)
				});
			}
		});
		const disposeOptions = register(`${TELEAGENT_STATUS_PATH}/options`, "POST", async (req, res) => {
			const body = await readJsonBody(req).catch(() => void 0) ?? {};
			if (!Array.isArray(body.disabledModels)) {
				sendJson$1(res, 400, {
					ok: false,
					error: "disabledModels 必须是字符串数组"
				});
				return;
			}
			try {
				await settings.setBlocked(body.disabledModels.filter((x) => typeof x === "string" && x !== ""));
				sendJson$1(res, 200, {
					ok: true,
					disabledModels: settings.blockedIds()
				});
			} catch (err) {
				sendJson$1(res, 500, {
					ok: false,
					error: String(err?.message ?? err)
				});
			}
		});
		const disposeProxyStart = startProxy === void 0 ? () => {} : register(TELEAGENT_PROXY_START_PATH, "POST", async (_req, res) => {
			try {
				await startProxy();
				sendJson$1(res, 200, { ok: true });
			} catch (err) {
				logger?.warn("dsh-teleagent-connect: 手动拉起指纹代理失败", err);
				sendJson$1(res, 503, {
					ok: false,
					error: String(err?.message ?? err)
				});
			}
		});
		return () => {
			disposeStatus();
			disposeLogin();
			disposeLogout();
			disposeWallet();
			disposeClaim();
			disposeOptions();
			disposeProxyStart();
		};
	}, "dsh-teleagent-connect: web routes");
}
// src/shim.ts
/**
* TeleAgent → DSH 的 loopback 网关。
*
* TeleAgent 的推理端点**本身就是标准 OpenAI 协议**（SSE / `tool_calls` /
* `usage` / `reasoning_content` 全部一致，2026-11-26 实测 prompt_tokens=39、
* 无服务端提示词注入），所以这里**不做 SSE 转换**。shim 做四件事：
*
*   1. 校验 pi-ai 带来的共享密钥（loopback 上防别的进程乱用）；
*   2. **视觉桥**：官方 chat-* 档收图片内容块并不可靠（其他档位 400 1210
*      「content.type 取值范围 ['text']」，chat-pro 还会随机路由到纯文本
*      后端）。带图请求先由官方专用视觉模型 `vision-standard` 看图产出文字
*      描述（`run-unit-type: tool_call`，即官方 `image_understanding` 工具的
*      调用形态），再把 `image_url` 内容块原位替换成描述文本，发给原模型 ——
*      上游看到的永远是纯文本（见 `bridgeVision`）；
*
*      ⚠ 卡片尺寸下限：任一边 < 14px 的图不发上游（官方回
*      `Image dimensions are too small`），直接降级为占位文本；
*   3. 对（可能被桥改写过的）请求体**原字节**算 v1 签名，组装 `X-*` 头
*      （见 sign.ts）；
*   4. 把上游 Response 原样交回去 —— 绝不读成功响应的流。
*
* ```
* dsh / pi-ai (openai-completions)
*    │  Authorization: Bearer <本进程随机密钥>
*    ▼
* shim (127.0.0.1:随机端口)
*    │  带图？→ 先调 vision-standard（tool_call）转文字描述（按图片哈希缓存）
*    │  X-Token + X-Superagent-Signature（每次现签）+ 渠道 apiKey …
*    ▼
* https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions
* ```
*
* @module dsh-teleagent-connect/shim
*/
const REQUEST_BODY_LIMIT = 67108864;
/** 流式响应空闲超时：上游长时间不吐字就断开，别把 DSH 挂死。 */
const STREAM_IDLE_TIMEOUT_MS = 18e4;
function readBody(req, limit = REQUEST_BODY_LIMIT) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > limit) {
				reject(/* @__PURE__ */ new Error("request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}
function sendJson(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(payload)
	});
	res.end(payload);
}
function safeEqual(a, b) {
	const ab = Buffer.from(a);
	const bb = Buffer.from(b);
	return ab.length === bb.length && timingSafeEqual(ab, bb);
}
function createTeleAgentShim(options) {
	const { credentials, ensureProxy, logger } = options;
	const token = randomBytes(32).toString("hex");
	let server;
	let port = 0;
	/**
	* 懒加载代理失败时的统一回应。
	*
	* ⚠ 绝不能在这之后「直接发往上游」：代理没起来时直连会让 TLS 指纹裸露，而那
	*   正是这个插件存在的理由。宁可让请求失败并说清原因。
	*/
	const sendProxyUnavailable = (res, error) => {
		sendJson(res, 503, { error: {
			type: "upstream_unreachable",
			code: "proxy_unavailable",
			message: `指纹代理未能启动，本次请求未发出（避免 TLS 指纹裸露）：${String(error?.message ?? error)}`
		} });
	};
	/**
	* 等指纹代理就绪；失败返回 false（调用方负责回错并终止请求）。
	*
	* 成功路径必须**在**任何 `fetch(inferUpstreamUrl(), …)` 之前，否则第一个请求
	* 会打到一个还没监听端口的地址上。
	*/
	const awaitProxy = async (res) => {
		if (ensureProxy === void 0) return true;
		try {
			await ensureProxy();
			return true;
		} catch (error) {
			logger?.error("dsh-teleagent-connect: 指纹代理懒加载失败", error);
			if (!res.destroyed && !res.headersSent) sendProxyUnavailable(res, error);
			return false;
		}
	};
	const ready = new Promise((resolve, reject) => {
		const active = createServer((req, res) => {
			handle(req, res).catch((err) => {
				if (res.destroyed) return;
				logger?.error("dsh-teleagent-connect: shim 处理请求失败", err);
				if (!res.headersSent) sendJson(res, 500, { error: {
					type: "internal",
					message: String(err?.message ?? err)
				} });
				else res.end();
			});
		});
		server = active;
		active.on("error", reject);
		active.listen(0, "127.0.0.1", () => {
			const addr = active.address();
			if (addr === null || typeof addr === "string") {
				reject(/* @__PURE__ */ new Error("shim 监听失败"));
				return;
			}
			port = addr.port;
			resolve();
		});
	});
	/**
	* 同一张图在会话历史里会随每次请求重放——不缓存的话每轮都要重付一次
	* 一次视觉模型调用 + 2~5 秒延迟。按 data URL 的 sha256 做键，LRU 上限 100 张
	* （内存缓存，重启后首次重付；描述不落盘——那是用户对话内容）。
	*/
	const visionCache = /* @__PURE__ */ new Map();
	const VISION_CACHE_MAX = 100;
	/**
	* 从 data URL 里取图片像素宽高 —— 手写最小头解析，支持 PNG / JPEG / WebP。
	*
	* 用途只是「任一边 < 14px 就别发」（官方视觉模型会回
	* `Image dimensions are too small`），所以只解开头一段、不引入解码库。
	* 拿不到（未知格式、非 base64、头被截断）时返回 undefined —— 调用方**保守放行**。
	*/
	function imageDimensions(dataUrl) {
		const comma = dataUrl.indexOf(",");
		if (comma < 0) return void 0;
		if (!/;base64$/i.test(dataUrl.slice(0, comma))) return void 0;
		const slice = dataUrl.slice(comma + 1, comma + 1 + 524288);
		const buf = Buffer.from(slice, "base64");
		return pngDimensions(buf) ?? jpegDimensions(buf) ?? webpDimensions(buf);
	}
	/** PNG：签名 + IHDR（宽高为大端 uint32）。 */
	function pngDimensions(b) {
		if (b.length < 24) return void 0;
		if (b[0] !== 137 || b[1] !== 80 || b[2] !== 78 || b[3] !== 71) return void 0;
		if (b.toString("ascii", 12, 16) !== "IHDR") return void 0;
		return {
			width: b.readUInt32BE(16),
			height: b.readUInt32BE(20)
		};
	}
	/** JPEG：扫描段标记，取第一个 SOF（C0–CF 除 C4/C8/CC）里的高宽。 */
	function jpegDimensions(b) {
		if (b.length < 4 || b[0] !== 255 || b[1] !== 216) return void 0;
		let i = 2;
		while (i + 1 < b.length) {
			if (b[i] !== 255) {
				i += 1;
				continue;
			}
			const marker = b[i + 1];
			if (marker === 255) {
				i += 1;
				continue;
			}
			if (marker === 216 || marker === 1 || marker >= 208 && marker <= 215) {
				i += 2;
				continue;
			}
			if (marker === 217 || marker === 218) return void 0;
			if (i + 4 > b.length) return void 0;
			const len = b.readUInt16BE(i + 2);
			if (marker >= 192 && marker <= 207 && marker !== 196 && marker !== 200 && marker !== 204) {
				if (i + 9 > b.length) return void 0;
				return {
					height: b.readUInt16BE(i + 5),
					width: b.readUInt16BE(i + 7)
				};
			}
			if (len < 2) return void 0;
			i += 2 + len;
		}
	}
	/** WebP：RIFF 容器里第一个块是 VP8X（扩展）/ VP8L（无损）/ VP8（有损）。 */
	function webpDimensions(b) {
		if (b.length < 30) return void 0;
		if (b.toString("ascii", 0, 4) !== "RIFF" || b.toString("ascii", 8, 12) !== "WEBP") return void 0;
		const fourcc = b.toString("ascii", 12, 16);
		const p = 20;
		if (fourcc === "VP8X") return {
			width: b.readUIntLE(24, 3) + 1,
			height: b.readUIntLE(27, 3) + 1
		};
		if (fourcc === "VP8L") {
			if (b[p] !== 47) return void 0;
			const bits = b.readUInt32LE(21);
			return {
				width: (bits & 16383) + 1,
				height: (bits >>> 14 & 16383) + 1
			};
		}
		if (fourcc === "VP8 ") {
			if (b[23] !== 157 || b[24] !== 1 || b[25] !== 42) return void 0;
			return {
				width: b.readUInt16LE(26) & 16383,
				height: b.readUInt16LE(28) & 16383
			};
		}
	}
	/**
	* 从视觉桥响应里拼出完整回答（一次性的工具调用，读完即弃）。
	*
	* 官方 `vision-standard` 是否接受 `stream: true` 未知，所以两种都兼容：
	* `text/event-stream` 按 SSE 帧拼 `delta.content`；普通 JSON 直接取
	* `choices[0].message.content`。判据是响应头而不是内容嗅探。
	*/
	async function consumeSSEText(res) {
		const contentType = res.headers.get("content-type") ?? "";
		const text = await res.text().catch(() => "");
		if (!/text\/event-stream/i.test(contentType)) {
			if (!/^\s*(?:data:|event:)/.test(text)) try {
				const message = JSON.parse(text).choices?.[0]?.message;
				if (typeof message?.content === "string") return message.content;
			} catch {}
		}
		let out = "";
		for (const line of text.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed.startsWith("data:")) continue;
			const payload = trimmed.slice(5).trim();
			if (payload === "" || payload === "[DONE]") continue;
			try {
				const delta = JSON.parse(payload).choices?.[0]?.delta;
				if (typeof delta?.content === "string") out += delta.content;
			} catch {}
		}
		return out;
	}
	/**
	* 让官方专用视觉模型（`VISION_BRIDGE_MODEL`）看一张图并返回文字描述；
	* 失败返回 undefined（调用方注入占位文本）。
	*
	* ⚠ 描述调用本身也是一次带签名的上游推理（`vision-standard` 计费倍率未知）。
	*   缓存命中时零成本。
	* ⚠ 必须同时发 `tool_call` 的 run-unit-type：第三方 dump 官方内核实测，只改
	*   run-unit-type 或只换模型都不生效，两者成对才被当作 `image_understanding`。
	*/
	async function describeImage(dataUrl, credential, signal, ensureProxy, logger) {
		const key = createHash("sha256").update(dataUrl).digest("hex");
		const cached = visionCache.get(key);
		if (cached !== void 0) return cached;
		const size = imageDimensions(dataUrl);
		if (size === void 0) logger?.info("dsh-teleagent-connect: 视觉桥未能解析图片尺寸，放行本次看图请求");
		else if (size.width < 14 || size.height < 14) {
			logger?.warn(`dsh-teleagent-connect: 视觉桥跳过看图：图片 ${size.width}×${size.height} 任一边小于 14px（上游会回 Image dimensions are too small），本次直接降级为占位文本`);
			return;
		}
		const body = JSON.stringify({
			model: VISION_BRIDGE_MODEL,
			messages: [{
				role: "user",
				content: [{
					type: "text",
					text: VISION_BRIDGE_PROMPT
				}, {
					type: "image_url",
					image_url: { url: dataUrl }
				}]
			}],
			stream: true
		});
		try {
			if (ensureProxy !== void 0) try {
				await ensureProxy();
			} catch (err) {
				logger?.warn("dsh-teleagent-connect: 视觉桥等代理就绪失败，本次跳过看图", err);
				return;
			}
			await respectRequestGap();
			const res = await fetch(inferUpstreamUrl(), {
				method: "POST",
				headers: buildInferHeaders({
					credential,
					body,
					runUnitType: "tool_call"
				}),
				body,
				signal: AbortSignal.any([signal, AbortSignal.timeout(9e4)])
			});
			if (!res.ok) {
				logger?.warn(`dsh-teleagent-connect: 视觉桥看图失败（HTTP ${res.status}，model=${VISION_BRIDGE_MODEL}）`);
				return;
			}
			const description = (await consumeSSEText(res)).trim();
			if (description === "") {
				logger?.warn("dsh-teleagent-connect: 视觉桥看图返回空描述");
				return;
			}
			visionCache.delete(key);
			visionCache.set(key, description);
			if (visionCache.size > VISION_CACHE_MAX) {
				const oldest = visionCache.keys().next().value;
				if (oldest !== void 0) visionCache.delete(oldest);
			}
			return description;
		} catch (err) {
			logger?.warn("dsh-teleagent-connect: 视觉桥看图异常", err);
			return;
		}
	}
	/**
	* 视觉桥入口：把请求体里所有图片内容块替换成文字描述。
	*
	* 命中视觉模型本身时 passthrough（防止自我套娃）；解析失败或没有图片时原样
	* 返回（保持「不必要不重写」）。单图描述失败时注入占位文本 —— 会话继续，
	* 而不是 400 炸掉。
	*/
	async function bridgeVision(raw, credential, signal, ensureProxy, logger) {
		let json;
		try {
			json = JSON.parse(raw);
		} catch {
			return raw;
		}
		if (!Array.isArray(json.messages)) return raw;
		if (json.model === "vision-standard") return raw;
		if (typeof json.model === "string" && NATIVE_IMAGE_MODELS.includes(json.model)) return raw;
		let replaced = 0;
		let described = 0;
		for (const message of json.messages) {
			if (!Array.isArray(message.content)) continue;
			for (let i = 0; i < message.content.length; i++) {
				const part = message.content[i];
				if (part?.type !== "image_url" || typeof part.image_url?.url !== "string" || part.image_url.url === "") continue;
				const description = await describeImage(part.image_url.url, credential, signal, ensureProxy, logger);
				message.content[i] = {
					type: "text",
					text: description === void 0 ? "[用户发送了一张图片，但图片识别本次失败。请告诉用户：图片识别服务暂时不可用，可重试或换一个模型。]" : `[用户发送了一张图片。图片内容描述：\n${description}\n]`
				};
				replaced += 1;
				if (description !== void 0) described += 1;
			}
		}
		if (replaced === 0) return raw;
		logger?.info(described > 0 ? `dsh-teleagent-connect: 视觉桥已转述 ${described}/${replaced} 张图片（经 ${VISION_BRIDGE_MODEL}）` : `dsh-teleagent-connect: 视觉桥未转述任何图片（${replaced} 张全部降级为占位文本）`);
		return JSON.stringify(json);
	}
	async function handle(req, res) {
		const auth = String(req.headers.authorization ?? "");
		if (!safeEqual(auth.startsWith("Bearer ") ? auth.slice(7) : "", token)) {
			sendJson(res, 401, { error: {
				type: "unauthorized",
				message: "shim token 不匹配"
			} });
			return;
		}
		const url = req.url ?? "/";
		if (!/\/chat\/completions\b/.test(url)) {
			sendJson(res, 404, { error: {
				type: "not_found",
				message: `shim 不处理 ${url}`
			} });
			return;
		}
		const credential = await credentials();
		if (credential === void 0) {
			sendJson(res, 401, { error: {
				type: "unauthorized",
				code: "not_signed_in",
				message: "尚未登录 TeleAgent，请在设置 → 插件 → TeleAgent 里粘贴 token 登录。"
			} });
			return;
		}
		if (res.destroyed) return;
		if (!await awaitProxy(res)) return;
		if (res.destroyed) return;
		const abort = new AbortController();
		const onClose = () => abort.abort();
		res.once("close", onClose);
		const body = await bridgeVision((await readBody(req)).toString("utf8"), credential, abort.signal, ensureProxy, logger);
		await respectRequestGap();
		const headers = buildInferHeaders({
			credential,
			body
		});
		let timer;
		const clearIdle = () => clearTimeout(timer);
		const waitFor = async (pending) => {
			timer = setTimeout(() => abort.abort(/* @__PURE__ */ new Error("TeleAgent 上游响应超时")), STREAM_IDLE_TIMEOUT_MS);
			try {
				return await pending;
			} finally {
				clearIdle();
			}
		};
		try {
			const upstream = await waitFor(fetch(inferUpstreamUrl(), {
				method: "POST",
				headers,
				body,
				signal: AbortSignal.any([abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
			}));
			if (upstream.ok) {
				await pipeThrough(upstream, res, abort.signal, waitFor);
				return;
			}
			await sendUpstreamError(upstream, res, waitFor);
		} catch (err) {
			if (res.destroyed) return;
			if (res.headersSent) {
				logger?.warn("dsh-teleagent-connect: 上游流中断", err);
				res.destroy();
				return;
			}
			sendJson(res, 503, { error: {
				type: "upstream_unreachable",
				code: "upstream_unreachable",
				message: `连不上 TeleAgent 网关：${String(abort.signal.reason?.message ?? err?.message ?? err)}`
			} });
		} finally {
			clearIdle();
			res.off("close", onClose);
			if (!res.writableEnded) abort.abort();
		}
	}
	async function sendUpstreamError(upstream, res, waitFor) {
		const text = await waitFor(upstream.text());
		if (upstream.status === 401 || /40104|40103|unsupported sign version|time.*sync|登录已过期|未登录/i.test(text)) {
			sendJson(res, 401, { error: {
				type: "sign_in_expired",
				code: "sign_in_expired",
				message: `TeleAgent 登录态或签名无效（HTTP ${upstream.status}），请在设置 → 插件 → TeleAgent 重新粘贴 token。${text.slice(0, 200)}`
			} });
			return;
		}
		if (upstream.status === 402 || /insufficient|积分不足|quota/i.test(text)) {
			sendJson(res, 402, { error: {
				type: "insufficient_quota",
				code: "insufficient_quota",
				message: `TeleAgent 积分不足：${text.slice(0, 300)}`
			} });
			return;
		}
		res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
		res.end(text || null);
	}
	/**
	* 把上游响应原样交回客户端。
	*
	* ⚠ 绝不在转发里解析/缓冲整条流 —— 字节原样写。
	*/
	async function pipeThrough(upstream, res, signal, waitFor) {
		const headers = {};
		const ct = upstream.headers.get("content-type") ?? "";
		headers["content-type"] = ct === "" ? "text/event-stream; charset=utf-8" : ct;
		headers["cache-control"] = "no-cache";
		res.writeHead(upstream.status, headers);
		if (upstream.body === null) {
			res.end();
			return;
		}
		res.flushHeaders();
		const reader = upstream.body.getReader();
		try {
			while (true) {
				signal.throwIfAborted();
				const { done, value } = await waitFor(reader.read());
				if (done) break;
				if (value !== void 0 && !res.write(value)) await once(res, "drain", { signal });
			}
			res.end();
		} finally {
			reader.cancel().catch(() => {});
		}
	}
	return {
		ready,
		baseUrl: () => `http://127.0.0.1:${port}`,
		token: () => token,
		close: async () => {
			const active = server;
			if (active === void 0) return;
			server = void 0;
			await ready.catch(() => {});
			await new Promise((resolve) => {
				active.close(() => resolve());
				active.closeAllConnections();
			});
		}
	};
}
// src/adapter.ts
/**
* `teleagent` pi-ai provider。
*
* 结构同 dsh-marvis-connect：loopback adapter，shim 负责签名与转发，
* 这里只描述模型并指向 shim 的 OpenAI 兼容端点。
*
* TeleAgent 上游是原生 OpenAI 形状（messages / tools / text / reasoning_content），
* 所以用 `openai-completions`。模型没有客户端可控的推理挡位 —— DeepSeek 系模型
* 会原生返回 `reasoning_content` 思维链（pi-ai 直接显示），但挡位不可调。
*
* @module dsh-teleagent-connect/adapter
*/
/** Provider route this bundle owns */
const TELEAGENT_PROVIDER = "teleagent";
/** 按积分倍率计费，无法折算成美元单价，成本记 0 */
const NO_COST = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0
};
const INERT_AUTH = {
	credentials: {
		async read() {},
		async list() {
			return [];
		},
		async modify() {
			throw new Error("dsh-teleagent-connect: no pi-ai credential lifecycle");
		},
		async delete() {}
	},
	authContext: {
		async env() {},
		async fileExists() {
			return false;
		}
	}
};
function toPiModel(model, baseUrl) {
	return {
		id: model.id,
		name: model.name,
		api: "openai-completions",
		provider: TELEAGENT_PROVIDER,
		baseUrl,
		input: model.supportsImages ? ["text", "image"] : ["text"],
		reasoning: false,
		cost: NO_COST,
		compat: { supportsDeveloperRole: false },
		...model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {},
		...model.maxTokens > 0 ? { maxTokens: model.maxTokens } : {}
	};
}
function createTeleAgentAdapter(options) {
	const { shim, disabledModels, resolveAttachments } = options;
	const buildModels = () => {
		const baseUrl = `${shim.baseUrl()}/v1`;
		const blocked = new Set(disabledModels());
		return allModels().filter((model) => !blocked.has(model.id)).map((model) => toPiModel(model, baseUrl));
	};
	const provider = {
		...createProvider({
			id: TELEAGENT_PROVIDER,
			name: "TeleAgent",
			auth: { apiKey: {
				name: "TeleAgent shim token",
				async resolve({ credential }) {
					const apiKey = credential?.key;
					return apiKey === void 0 || apiKey.length === 0 ? void 0 : {
						auth: { apiKey },
						source: "TeleAgent"
					};
				}
			} },
			models: buildModels(),
			api: openAICompletionsApi()
		}),
		getModels: () => buildModels()
	};
	const profileFields = {
		provider: TELEAGENT_PROVIDER,
		displayName: "TeleAgent",
		streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
		retryPolicy: resolveRetryPolicy(void 0, "dsh-teleagent-connect retryPolicy"),
		configuredMaxTokens: /* @__PURE__ */ new Map(),
		modelErrors: /* @__PURE__ */ new Map(),
		maxRequestImageBytes: 20971520,
		requestImagePixelBudget: 4194304,
		requestImageMaxBytes: 1048576,
		maxImageBytes: 1048576,
		requestImageBudgetCount: 4,
		piProvider: provider
	};
	const buildProfile = () => ({
		...profileFields,
		piProvider: {
			...provider,
			models: buildModels()
		}
	});
	let profiles = /* @__PURE__ */ new Map([[TELEAGENT_PROVIDER, buildProfile()]]);
	return {
		adapter: new PiAiAdapter({
			profiles: () => profiles,
			auth: INERT_AUTH,
			resolveApiKey: async () => shim.token(),
			...resolveAttachments === void 0 ? {} : { resolveAttachments },
			resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(attachments, (p) => p, ref)
		}),
		invalidate: () => {
			profiles = /* @__PURE__ */ new Map([[TELEAGENT_PROVIDER, buildProfile()]]);
		}
	};
}
// src/index.ts
/** Stable Cordis plugin name (matched by cordis.patch.yml) */
const name = "llm-teleagent";
/** The llm service is required before the provider can register. */
const inject = ["llm"];
function apply(ctx, _config = {}) {
	let disposed = false;
	ctx.effect(() => () => {
		disposed = true;
	});
	const store = new TeleAgentAuthStore();
	/**
	* 模型禁用清单（插件自己的文件，不进 settings —— 理由见 model-store.ts）。
	*
	* 同步读盘必须在 apply() 里完成：卡片路由已经注册、但 shim 可能还没 ready，
	* 这中间点一下开关会用空清单覆盖掉磁盘上已有的禁用清单（marvis 插件实测丢过）。
	*/
	const modelStore = new TeleAgentModelStore(teleagentModelsPath());
	modelStore.loadSync();
	/** shim 的签名头需要 `token / device_id / install_id` + 伪装材料（cookie/UA/版本）。 */
	const credentials = async () => {
		const credential = await store.load();
		if (credential === void 0) return void 0;
		return {
			token: credential.token,
			device_id: credential.device_id,
			install_id: credential.install_id,
			...credential.cookies === void 0 ? {} : { cookies: credential.cookies },
			...credential.userAgent === void 0 ? {} : { userAgent: credential.userAgent },
			...credential.appVersion === void 0 ? {} : { appVersion: credential.appVersion }
		};
	};
	store.load().catch(() => void 0);
	(async () => {
		let teleagent;
		const proxy = await startManagedProxy(ctx.logger);
		if (proxy.available) setProxyBaseUrl(proxy.baseUrl);
		ctx.effect(() => () => {
			proxy.stop().catch(() => {});
		});
		const shim = createTeleAgentShim({
			credentials,
			logger: ctx.logger,
			ensureProxy: () => proxy.ensure()
		});
		ctx.effect(() => () => {
			shim.close().catch(() => {});
		});
		try {
			await shim.ready;
		} catch (error) {
			ctx.logger.error("dsh-teleagent-connect: shim 启动失败，provider 未注册", error);
			await proxy.stop().catch(() => {});
			return;
		}
		if (disposed) {
			await proxy.stop().catch(() => {});
			return;
		}
		let reapply;
		const settings = {
			blockedIds: () => modelStore.blocked(),
			setBlocked: async (ids) => {
				await modelStore.save(ids);
				announceModels();
			}
		};
		/**
		* 目录变了之后必须做的一件事。
		*
		* `invalidate()` 只重建 adapter 内部的 profiles，**不会**通知前端；前端模型
		* 选择器监听 `llm/models-updated(provider)`，收到才重新拉 `listModels()`。
		*/
		const announceModels = () => {
			reapply?.();
			ctx.events.emit("llm/models-updated", TELEAGENT_PROVIDER);
		};
		teleagent = createTeleAgentAdapter({
			shim,
			disabledModels: () => modelStore.blocked(),
			resolveAttachments: () => ctx.get("attachments")
		});
		reapply = () => teleagent?.invalidate();
		const releaseAdapter = ctx.llm.registerAdapter([TELEAGENT_PROVIDER], teleagent.adapter);
		ctx.llm.registerConfigurableProviders([{
			provider: TELEAGENT_PROVIDER,
			displayName: "TeleAgent",
			settingsNs: "teleagent",
			settingsPath: [],
			declared: false
		}]);
		ctx.effect(() => () => {
			releaseAdapter();
		});
		ctx.inject(["webServer"], (webCtx) => {
			registerTeleAgentRoutes(webCtx, {
				store,
				settings,
				logger: webCtx.logger,
				proxyState: () => proxy.probe(),
				startProxy: () => proxy.ensure()
			});
		});
		ctx.logger.info(`dsh-teleagent-connect: shim 已启动 ${shim.baseUrl()}（未登录时请到设置 → 插件 → TeleAgent 粘贴 token）`);
	})().catch((error) => {
		ctx.logger.error("dsh-teleagent-connect: 初始化失败", error);
	});
}
export { TELEAGENT_PROVIDER, apply, dshHome, inject, name };
