import { t as AssistantMessageEventStream } from "./event-stream-DSiaPuJW.mjs";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { createProvider } from "@earendil-works/pi-ai";
import { resolveImageAttachmentAccess, resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
import { createServer } from "node:http";
import { once } from "node:events";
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
	} catch {
		await unlink(tmp).catch(() => {});
		await writeFile(path, body, { mode: 384 });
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
	/** 写清单：先更新内存，再落盘。 */
	async save(ids) {
		const next = sanitize(ids);
		this.cached = next;
		this.loaded = true;
		const body = {
			version: 1,
			disabledModels: next
		};
		const run = this.writeChain.then(() => writeJsonAtomic(this.path, body), () => writeJsonAtomic(this.path, body));
		this.writeChain = run.then(() => void 0, () => void 0);
		await run;
	}
};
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
const DAY_TASK_PATH = "/user/portal/companyStore/v3/checkDayTask";
const CHECK_TASK_PATH = "/user/portal/companyStore/checkTask";
const DAILY_LOGIN_TYPE = "daily_login";
const ROUTE_TARGET = "ops-gateway";
const USER_AGENT = "super-agent/1.0";
/** 上游请求超时。 */
const REQUEST_TIMEOUT_MS = 12e4;
/**
* 静态模型表。
*
* 来源：网页版 `GET /api/v1/model-options`（2026-11-26）+ anbulang/dsh-connect-teleagent
* README 的模型表（与网关行为互相印证）。上下文/输出上限取自 anbulang 的实测值。
*
* ⚠ `model` 字段直接用官方 id；网页版实测它们全部可用（chat-lite 已真请求验证）。
*/
const MODELS = [
	{
		id: "chat-pro",
		name: "智能",
		contextWindow: 4e5,
		maxTokens: 65536,
		supportsImages: true,
		creditsRate: .6
	},
	{
		id: "chat-flagship",
		name: "旗舰",
		contextWindow: 4e5,
		maxTokens: 65536,
		supportsImages: false,
		creditsRate: 1
	},
	{
		id: "chat-flash",
		name: "极速",
		contextWindow: 4e5,
		maxTokens: 65536,
		supportsImages: true,
		creditsRate: .2
	},
	{
		id: "chat-lite",
		name: "轻量",
		contextWindow: 1e5,
		maxTokens: 65536,
		supportsImages: false,
		creditsRate: .5
	},
	{
		id: "chat-nano",
		name: "轻速",
		contextWindow: 1e5,
		maxTokens: 65536,
		supportsImages: false,
		creditsRate: .1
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
/**
* 组装一条推理请求的完整头集合。
*
* ⚠ `body` 必须与传给 fetch 的字节完全一致：网关会重算 bodyHash。
*
* @param args.body 实际发送的请求体原始字符串/Buffer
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
	const sessionId = trackingId("ses");
	const headers = {
		"accept": "text/event-stream",
		"authorization": `Bearer ${CHANNEL_API_KEY}`,
		"cache-control": "no-cache",
		"content-type": "application/json",
		"user-agent": USER_AGENT,
		"x-app-version": APP_VERSION,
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
		"x-teleai-run-unit-type": "agent_loop",
		"x-teleai-upstream-request-id": randomUUID(),
		"x-token": token
	};
	if (credential.device_id !== void 0) headers["x-superagent-device-id"] = credential.device_id;
	if (installId !== "") headers["x-superagent-install-id"] = installId;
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
/** 推理端点完整 URL。 */
const INFER_URL = API_BASE + INFER_PATH;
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
*   2. cookie 字符串（`…; x-token=Em9xR4:eyJ…; …`）
*   3. 整条 cURL（`-b '…x-token=…'` 或 `-H 'x-token: …'`，甚至 `X-Token` 头）
*
* 统一用 JWT 形状的正则抓第一个 `租户:eyJ…` 结构，其余内容（引号、分号、
* 请求头名）全部忽略。抓不到返回 undefined。
*/
function extractToken(pasted) {
	return /([A-Za-z0-9_-]{2,}:(eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+))/.exec(pasted)?.[1];
}
function registerTeleAgentRoutes(ctx, options) {
	const { store, settings, logger } = options;
	ctx.effect(() => {
		const disposeStatus = ctx.webServer.register({
			kind: "exact",
			path: TELEAGENT_STATUS_PATH,
			handler: async (_req, res) => {
				const credential = await store.load();
				const blocked = settings.blockedIds();
				sendJson$1(res, 200, {
					signedIn: credential !== void 0,
					...credential === void 0 ? {} : {
						accountId: credential.accountId,
						accountName: credential.accountName,
						phone: credential.phone,
						token: maskToken(credential.token),
						deviceId: maskToken(credential.device_id),
						installId: maskToken(credential.install_id),
						expiresAt: credential.expiresAt
					},
					models: allModels().map((model) => modelView(model, blocked.includes(model.id)))
				});
			}
		});
		const disposeLogin = ctx.webServer.register({
			kind: "exact",
			path: TELEAGENT_LOGIN_PATH,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendJson$1(res, 405, {
						ok: false,
						error: "method not allowed"
					});
					return;
				}
				const parsed = await readJsonBody(req).catch(() => void 0);
				if (parsed === void 0) {
					sendJson$1(res, 400, {
						ok: false,
						error: "请求体不是合法 JSON 或过大"
					});
					return;
				}
				const token = extractToken(String(parsed.token ?? "").trim()) ?? "";
				if (token === "") {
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
				const prev = await store.load();
				const savedIds = await loadClientIds();
				const candidate = {
					token,
					device_id: savedIds?.device_id ?? prev?.device_id ?? crypto.randomUUID(),
					install_id: savedIds?.install_id ?? prev?.install_id ?? crypto.randomUUID()
				};
				const info = await fetchUserInfo(candidate);
				if (info === void 0) {
					sendJson$1(res, 401, {
						ok: false,
						error: "token 无效或已过期（user_info 校验失败）。请在网页版重新登录后复制新的 x-token。"
					});
					return;
				}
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
				logger?.info(`dsh-teleagent-connect: 登录成功 ${info.accountName}（${info.accountId}）`);
				sendJson$1(res, 200, {
					ok: true,
					account: info.accountName,
					...expiresAt === void 0 ? {} : { expiresAt }
				});
			}
		});
		const disposeLogout = ctx.webServer.register({
			kind: "exact",
			path: TELEAGENT_LOGOUT_PATH,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendJson$1(res, 405, {
						ok: false,
						error: "method not allowed"
					});
					return;
				}
				await store.clear();
				sendJson$1(res, 200, { ok: true });
			}
		});
		const disposeWallet = ctx.webServer.register({
			kind: "exact",
			path: TELEAGENT_WALLET_PATH,
			handler: async (_req, res) => {
				const credential = await store.load();
				if (credential === void 0) {
					sendJson$1(res, 400, {
						ok: false,
						error: "尚未登录 TeleAgent"
					});
					return;
				}
				try {
					const [balance, checkin] = await Promise.all([fetchBalance(credential), fetchCheckinStatus(credential).catch(() => void 0)]);
					if (balance === void 0) throw new Error("积分余额读取失败");
					sendJson$1(res, 200, {
						ok: true,
						balance,
						...checkin === void 0 ? {} : { checkin }
					});
				} catch (err) {
					sendJson$1(res, 502, {
						ok: false,
						error: String(err?.message ?? err)
					});
				}
			}
		});
		const disposeClaim = ctx.webServer.register({
			kind: "exact",
			path: TELEAGENT_CLAIM_PATH,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendJson$1(res, 405, {
						ok: false,
						error: "method not allowed"
					});
					return;
				}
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
			}
		});
		const disposeOptions = ctx.webServer.register({
			kind: "exact",
			path: `${TELEAGENT_STATUS_PATH}/options`,
			handler: async (req, res) => {
				if (req.method !== "POST") {
					sendJson$1(res, 405, {
						ok: false,
						error: "method not allowed"
					});
					return;
				}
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
			}
		});
		return () => {
			disposeStatus();
			disposeLogin();
			disposeLogout();
			disposeWallet();
			disposeClaim();
			disposeOptions();
		};
	}, "dsh-teleagent-connect: web routes");
}
// node_modules/.pnpm/@earendil-works+pi-ai@1.6.0_72654d1a72b1bd8d59073e8d6da96917/node_modules/@earendil-works/pi-ai/dist/api/lazy.js
function createSetupErrorMessage(model, error, timestamp, stopReason) {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				total: 0
			}
		},
		stopReason,
		errorMessage: error instanceof Error ? error.message : String(error),
		timestamp
	};
}
function hasResult(source) {
	return typeof source.result === "function";
}
async function forwardStream(target, source, observer, observeResult) {
	let result;
	for await (const event of source) {
		target.push(event);
		observer?.onEvent?.(event);
		if (event.type === "done") result = event.message;
		else if (event.type === "error") result = event.error;
	}
	if (hasResult(source)) result = await source.result();
	target.end(result);
	observeResult(result);
}
/**
* Returns a stream synchronously while running async setup (auth resolution,
* lazy module loading) behind it. Setup failures terminate the stream with an
* error event.
*/
function lazyStream(model, setup, observer, signal) {
	const startedAt = Date.now();
	const outer = new AssistantMessageEventStream();
	let observedResult = false;
	const observeResult = (result) => {
		if (observedResult) return;
		observedResult = true;
		observer?.onResult?.(result);
	};
	setup().then((inner) => forwardStream(outer, inner, observer, observeResult)).catch((error) => {
		const reason = signal?.aborted ? "aborted" : "error";
		const message = createSetupErrorMessage(model, error, startedAt, reason);
		const event = {
			type: "error",
			reason,
			error: message
		};
		outer.push(event);
		observer?.onEvent?.(event);
		outer.end(message);
		observeResult(message);
	});
	return outer;
}
function lazyApi(load, capabilities) {
	const api = {
		stream: (model, context, options) => lazyStream(model, async () => (await load()).stream(model, context, options), void 0, options?.signal),
		streamSimple: (model, context, options) => lazyStream(model, async () => (await load()).streamSimple(model, context, options), void 0, options?.signal)
	};
	if (capabilities?.fetchDeferred) api.fetchDeferred = (model, handle, options) => lazyStream(model, async () => {
		const implementation = await load();
		if (!implementation.fetchDeferred) throw new Error("API does not support deferred responses");
		return implementation.fetchDeferred(model, handle, options);
	}, void 0, options?.signal);
	if (capabilities?.cancelDeferred) api.cancelDeferred = async (model, handle, options) => {
		const implementation = await load();
		if (!implementation.cancelDeferred) throw new Error("API cannot cancel deferred responses");
		await implementation.cancelDeferred(model, handle, options);
	};
	return api;
}
// node_modules/.pnpm/@earendil-works+pi-ai@1.6.0_72654d1a72b1bd8d59073e8d6da96917/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.lazy.js
const openAICompletionsApi = () => lazyApi(() => import("./openai-completions-Bn8IdfFp.mjs"));
// src/shim.ts
/**
* TeleAgent → DSH 的 loopback 网关。
*
* TeleAgent 的推理端点**本身就是标准 OpenAI 协议**（SSE / `tool_calls` /
* `usage` / `reasoning_content` 全部一致，2026-11-26 实测 prompt_tokens=39、
* 无服务端提示词注入），所以这里**不做任何请求体归一化、不做 SSE 转换**。
* shim 只做三件事：
*
*   1. 校验 pi-ai 带来的共享密钥（loopback 上防别的进程乱用）；
*   2. 对请求体**原字节**算 v1 签名，组装 `X-*` 头（见 sign.ts）；
*   3. 把上游 Response 原样交回去 —— 绝不读成功响应的流。
*
* ```
* dsh / pi-ai (openai-completions)
*    │  Authorization: Bearer <本进程随机密钥>
*    ▼
* shim (127.0.0.1:随机端口)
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
	const { credentials, logger } = options;
	const token = randomBytes(32).toString("hex");
	let server;
	let port = 0;
	const ready = new Promise((resolve, reject) => {
		server = createServer((req, res) => {
			handle(req, res).catch((err) => {
				logger?.error("dsh-teleagent-connect: shim 处理请求失败", err);
				if (!res.headersSent) sendJson(res, 500, { error: {
					type: "internal",
					message: String(err?.message ?? err)
				} });
				else res.end();
			});
		});
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			if (addr === null || typeof addr === "string") {
				reject(/* @__PURE__ */ new Error("shim 监听失败"));
				return;
			}
			port = addr.port;
			resolve();
		});
	});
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
		const body = (await readBody(req)).toString("utf8");
		const headers = buildInferHeaders({
			credential,
			body
		});
		let upstream;
		try {
			upstream = await fetch(INFER_URL, {
				method: "POST",
				headers,
				body,
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
			});
		} catch (err) {
			sendJson(res, 503, { error: {
				type: "upstream_unreachable",
				code: "upstream_unreachable",
				message: `连不上 TeleAgent 网关：${String(err?.message ?? err)}`
			} });
			return;
		}
		if (upstream.ok) {
			await pipeThrough(upstream, res);
			return;
		}
		const text = await upstream.text().catch(() => "");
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
	async function pipeThrough(upstream, res) {
		const headers = {};
		const ct = upstream.headers.get("content-type") ?? "";
		headers["content-type"] = ct === "" ? "text/event-stream; charset=utf-8" : ct;
		headers["cache-control"] = "no-cache";
		res.writeHead(upstream.status, headers);
		if (upstream.body === null) {
			res.end();
			return;
		}
		const reader = upstream.body.getReader();
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value === void 0) continue;
				res.write(Buffer.from(value));
			}
		} catch (err) {
			logger?.warn("dsh-teleagent-connect: 上游流中断", err);
		} finally {
			try {
				await reader.cancel();
			} catch {}
			res.end();
		}
	}
	return {
		ready,
		baseUrl: () => `http://127.0.0.1:${port}`,
		token: () => token,
		close: async () => {
			if (server === void 0) return;
			server.close();
			await once(server, "close").catch(() => {});
			server = void 0;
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
	/** shim 的签名头需要 `token / device_id / install_id` 三件套。 */
	const credentials = async () => {
		const credential = await store.load();
		if (credential === void 0) return void 0;
		return {
			token: credential.token,
			device_id: credential.device_id,
			install_id: credential.install_id
		};
	};
	store.load().catch(() => void 0);
	(async () => {
		let teleagent;
		const shim = createTeleAgentShim({
			credentials,
			logger: ctx.logger
		});
		try {
			await shim.ready;
		} catch (error) {
			ctx.logger.error("dsh-teleagent-connect: shim 启动失败，provider 未注册", error);
			return;
		}
		if (disposed) return;
		let reapply;
		const settings = {
			blockedIds: () => modelStore.blocked(),
			setBlocked: async (ids) => {
				await modelStore.save(ids);
				reapply?.();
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
				logger: webCtx.logger
			});
		});
		ctx.effect(() => () => {
			shim.close().catch(() => {});
		});
		ctx.logger.info(`dsh-teleagent-connect: shim 已启动 ${shim.baseUrl()}（未登录时请到设置 → 插件 → TeleAgent 粘贴 token）`);
	})().catch((error) => {
		ctx.logger.error("dsh-teleagent-connect: 初始化失败", error);
	});
}
export { TELEAGENT_PROVIDER, apply, dshHome, inject, name };
