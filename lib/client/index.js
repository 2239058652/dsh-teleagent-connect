window.__ModuleLoader__.load({
  id: "dsh-teleagent-connect",
  factory(require) {
    var module = { exports: {} };
    var exports = module.exports;
Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
let react = require("react");
let react_jsx_runtime = require("react/jsx-runtime");
// src/client/TeleAgentCard.tsx
const C = {
	bgLayer1: "var(--dsw-alias-bg-layer-1, #ffffff)",
	bgLayer2: "var(--dsw-alias-bg-layer-2, #f5f5f5)",
	borderL2: "var(--dsw-alias-border-l2, #e5e5e5)",
	labelPrimary: "var(--dsw-alias-label-primary, #171717)",
	labelSecondary: "var(--dsw-alias-label-secondary, #737373)",
	labelTertiary: "var(--dsw-alias-label-tertiary, #a3a3a3)",
	brand: "var(--dsw-alias-brand-primary, #2563eb)",
	error: "var(--dsw-alias-state-error-primary, #dc2626)",
	warn: "var(--dsw-alias-state-warn-primary, #d97706)",
	success: "var(--dsw-alias-state-business-primary, #15803d)",
	radiusSm: "var(--dsw-radius-sm, 4px)",
	radiusMd: "var(--dsw-radius-md, 8px)"
};
const MONO = { fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" };
const CARD = {
	background: C.bgLayer1,
	border: `1px solid ${C.borderL2}`,
	borderRadius: C.radiusMd,
	padding: 16,
	display: "flex",
	flexDirection: "column",
	gap: 14
};
const LABEL = {
	fontSize: 12,
	color: C.labelSecondary,
	marginBottom: 4
};
const INPUT = {
	width: "100%",
	boxSizing: "border-box",
	padding: "7px 10px",
	fontSize: 13,
	border: `1px solid ${C.borderL2}`,
	borderRadius: C.radiusSm,
	background: C.bgLayer1,
	color: C.labelPrimary,
	...MONO
};
/**
* 按钮样式。
*
* ⚠ 不要用「品牌色背景 + 白色文字」：DSH 深色主题下 `--dsw-alias-brand-primary`
*   本身是浅色（近白），白字压上去等于隐形（实测「粘贴 token 登录」按钮在深色
*   模式下不可见）。改成描边式：品牌色做边框和文字，背景走主题层色，浅色/深色
*   主题都保持对比度。
*/
function buttonStyle(primary) {
	return {
		padding: "7px 14px",
		fontSize: 13,
		borderRadius: C.radiusSm,
		cursor: "pointer",
		fontWeight: primary ? 600 : 400,
		border: `1px solid ${primary ? C.brand : C.borderL2}`,
		background: primary ? C.bgLayer2 : C.bgLayer1,
		color: primary ? C.brand : C.labelPrimary
	};
}
function humanLeft$1(ms) {
	if (ms <= 0) return "已过期";
	const days = Math.floor(ms / 864e5);
	if (days >= 1) return `${days} 天`;
	const hours = Math.floor(ms / 36e5);
	const minutes = Math.floor(ms % 36e5 / 6e4);
	return hours > 0 ? `${hours} 小时 ${minutes} 分` : `${minutes} 分`;
}
function fmt$1(n) {
	if (!Number.isFinite(n)) return "0";
	return `${n < 0 ? "-" : ""}${String(Math.trunc(Math.abs(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
}
/** token 数的紧凑显示：1M / 256K / 65,536（整数千保留完整数字，避免 66K 这种误读）。 */
function formatWindow$1(tokens) {
	if (!Number.isFinite(tokens) || tokens <= 0) return "-";
	if (tokens >= 1e6) {
		const millions = tokens / 1e6;
		return `${millions >= 10 ? Math.round(millions) : Number(millions.toFixed(1))}M`;
	}
	if (tokens % 1e3 === 0 && tokens < 1e5) return `${tokens / 1e3}K`;
	return fmt$1(tokens);
}
/**
* 模型的中文显示名。
*
* 目录里的 name 现在带着倍率后缀（「智能 · x0.6」，给选择器用）；表格里
* 倍率单独一列，这里把后缀剥掉，否则一列里出现两次倍率。
*/
function displayNameOf(m) {
	const raw = m.name ?? "";
	const idx = raw.lastIndexOf(" · x");
	const freeIdx = raw.lastIndexOf(" · 免费");
	const cut = Math.max(idx, freeIdx);
	return cut > 0 ? raw.slice(0, cut) : raw === "" ? m.id : raw;
}
/** 表格表头 / 数值单元格的共用样式。 */
const TABLE_HEAD = {
	fontSize: 11,
	color: C.labelTertiary,
	fontWeight: 500,
	paddingBottom: 4,
	borderBottom: `1px solid ${C.borderL2}`
};
const TABLE_HEAD_RIGHT = {
	...TABLE_HEAD,
	textAlign: "right"
};
const CELL_NUM = {
	textAlign: "right",
	fontSize: 11
};
async function requireOk(res, fallback) {
	const body = await res.json().catch(() => void 0);
	if (!res.ok || body?.ok !== true) throw new Error(body?.error ?? `${fallback}（HTTP ${res.status}）`);
}
function TeleAgentCard() {
	const [status, setStatus] = (0, react.useState)(null);
	const [wallet, setWallet] = (0, react.useState)(null);
	const [now, setNow] = (0, react.useState)(() => Date.now());
	const [busy, setBusy] = (0, react.useState)(false);
	const [message, setMessage] = (0, react.useState)(null);
	const [pasted, setPasted] = (0, react.useState)("");
	const [showLogin, setShowLogin] = (0, react.useState)(false);
	const refreshStatus = (0, react.useCallback)(async () => {
		try {
			const res = await fetch("/api/teleagent/status");
			if (!res.ok) throw new Error(`无法读取 TeleAgent 状态（HTTP ${res.status}）`);
			setStatus(await res.json());
		} catch (error) {
			setMessage({
				type: "err",
				text: error instanceof Error ? error.message : String(error)
			});
		}
	}, []);
	const refreshWallet = (0, react.useCallback)(async () => {
		try {
			const res = await fetch("/api/teleagent/wallet");
			setWallet(await res.json());
		} catch (error) {
			setWallet({
				ok: false,
				error: error instanceof Error ? error.message : String(error)
			});
		}
	}, []);
	(0, react.useEffect)(() => {
		refreshStatus();
	}, [refreshStatus]);
	(0, react.useEffect)(() => {
		if (status?.signedIn === true) refreshWallet();
	}, [status?.signedIn, refreshWallet]);
	(0, react.useEffect)(() => {
		const timer = setInterval(() => setNow(Date.now()), 3e4);
		return () => clearInterval(timer);
	}, []);
	const submitToken = (0, react.useCallback)(async () => {
		if (pasted.trim() === "") {
			setMessage({
				type: "err",
				text: "请先粘贴 X-Token。"
			});
			return;
		}
		setBusy(true);
		setMessage(null);
		try {
			const res = await fetch("/api/teleagent/login", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ token: pasted.trim() })
			});
			let json;
			try {
				json = await res.json();
			} catch {
				throw new Error(`登录接口返回无效响应（HTTP ${res.status}）`);
			}
			if (json.ok === true) {
				setMessage({
					type: "ok",
					text: `登录成功：${json.account ?? ""}`
				});
				setPasted("");
				setShowLogin(false);
				await refreshStatus();
			} else setMessage({
				type: "err",
				text: json.error ?? "登录失败"
			});
		} catch (error) {
			setMessage({
				type: "err",
				text: error instanceof Error ? error.message : String(error)
			});
		} finally {
			setBusy(false);
		}
	}, [pasted, refreshStatus]);
	const logout = (0, react.useCallback)(async () => {
		setBusy(true);
		setMessage(null);
		try {
			await requireOk(await fetch("/api/teleagent/logout", { method: "POST" }), "退出登录失败");
			setWallet(null);
			setMessage({
				type: "ok",
				text: "已退出登录。"
			});
			await refreshStatus();
		} catch (error) {
			setMessage({
				type: "err",
				text: error instanceof Error ? error.message : String(error)
			});
		} finally {
			setBusy(false);
		}
	}, [refreshStatus]);
	const claim = (0, react.useCallback)(async () => {
		setBusy(true);
		setMessage(null);
		try {
			const json = await (await fetch("/api/teleagent/claim", { method: "POST" })).json();
			if (json.ok === true) {
				setMessage({
					type: "ok",
					text: json.claimed === true ? "已领取今日签到积分。" : "上游未确认领取状态，可刷新查看。"
				});
				await refreshWallet();
			} else setMessage({
				type: "err",
				text: json.error ?? "领取失败"
			});
		} catch (error) {
			setMessage({
				type: "err",
				text: error instanceof Error ? error.message : String(error)
			});
		} finally {
			setBusy(false);
		}
	}, [refreshWallet]);
	const toggleModel = (0, react.useCallback)(async (id, disabled) => {
		setBusy(true);
		setMessage(null);
		try {
			if (status === null) return;
			const next = status.models.filter((model) => model.id === id ? disabled : model.disabled).map((model) => model.id);
			await requireOk(await fetch("/api/teleagent/status/options", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ disabledModels: next })
			}), "模型开关保存失败");
			await refreshStatus();
		} catch (error) {
			setMessage({
				type: "err",
				text: error instanceof Error ? error.message : String(error)
			});
		} finally {
			setBusy(false);
		}
	}, [status, refreshStatus]);
	/**
	* 手动拉起指纹代理。
	*
	* 代理是懒加载的：不点这个按钮，首次调用 TeleAgent 模型时也会自动拉起。
	* 走完 POST 之后再刷新状态，卡片就从「未启动」变成「运行中」。
	*/
	const startProxy = (0, react.useCallback)(async () => {
		setBusy(true);
		setMessage(null);
		try {
			await requireOk(await fetch("/api/teleagent/proxy/start", { method: "POST" }), "拉起指纹代理失败");
			setMessage({
				type: "ok",
				text: "指纹代理已拉起。"
			});
			await refreshStatus();
		} catch (error) {
			setMessage({
				type: "err",
				text: error instanceof Error ? error.message : String(error)
			});
			await refreshStatus();
		} finally {
			setBusy(false);
		}
	}, [refreshStatus]);
	const signedIn = status?.signedIn === true;
	const models = status?.models ?? [];
	const proxy = status?.proxy ?? void 0;
	const left = status?.expiresAt === void 0 ? 0 : status.expiresAt - now;
	const balanceInfo = wallet?.balance;
	const balance = balanceInfo?.balance;
	const checkin = wallet?.checkin;
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
		style: CARD,
		children: [
			/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: {
					display: "flex",
					alignItems: "baseline",
					gap: 10
				},
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: {
						fontSize: 15,
						fontWeight: 600,
						color: C.labelPrimary
					},
					children: "TeleAgent"
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: {
						fontSize: 12,
						color: C.labelTertiary
					},
					children: "天翼星辰 · OpenAI 兼容直连 · 无服务端提示词注入"
				})]
			}),
			proxy !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: {
					fontSize: 12,
					color: proxy.available ? C.success : proxy.lazy === true ? C.labelSecondary : C.error
				},
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [proxy.available ? "✓ " : proxy.lazy === true ? "· " : "⚠ 未生效：", proxy.detail] }),
					!proxy.available && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						style: {
							color: C.labelSecondary,
							marginTop: 2
						},
						children: proxy.hint ?? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
							"补救：把 ",
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: MONO,
								children: "teleagent-tls-proxy.exe"
							}),
							" 放到插件的",
							" ",
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: MONO,
								children: "tls-proxy/bin/"
							}),
							" 目录后重启 DSH。"
						] })
					}),
					proxy.starter === true && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						style: { marginTop: 6 },
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							style: buttonStyle(false),
							disabled: busy,
							onClick: () => void startProxy(),
							children: "立即拉起指纹代理"
						})
					})
				]
			}),
			message !== null && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				style: {
					fontSize: 12,
					padding: "8px 10px",
					borderRadius: C.radiusSm,
					background: C.bgLayer2,
					color: message.type === "ok" ? C.success : C.error,
					whiteSpace: "pre-wrap",
					wordBreak: "break-word"
				},
				children: message.text
			}),
			/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				style: LABEL,
				children: "登录状态"
			}), signedIn ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: {
					display: "flex",
					flexDirection: "column",
					gap: 6
				},
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: {
							fontSize: 13,
							color: C.labelPrimary
						},
						children: [
							status?.accountName !== void 0 && status.accountName !== "" ? status.accountName : "已登录",
							status?.phone !== void 0 && status.phone !== "" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: {
									color: C.labelSecondary,
									marginLeft: 8,
									fontSize: 12
								},
								children: status.phone
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
								style: {
									color: left <= 0 ? C.error : left < 2592e5 ? C.warn : C.success,
									marginLeft: 10,
									fontSize: 12
								},
								children: ["token 剩余 ", humanLeft$1(left)]
							})
						]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: {
							fontSize: 12,
							color: C.labelSecondary,
							...MONO
						},
						children: [
							"token ",
							status?.token,
							" · device ",
							status?.deviceId,
							" · install ",
							status?.installId
						]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: {
							display: "flex",
							gap: 8,
							marginTop: 2
						},
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							style: buttonStyle(false),
							disabled: busy,
							onClick: () => void logout(),
							children: "退出登录"
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							style: buttonStyle(false),
							disabled: busy,
							onClick: () => void refreshStatus(),
							children: "刷新"
						})]
					})
				]
			}) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: {
					display: "flex",
					flexDirection: "column",
					gap: 8
				},
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: {
						display: "flex",
						gap: 8,
						alignItems: "center"
					},
					children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						style: buttonStyle(true),
						disabled: busy,
						onClick: () => setShowLogin((v) => !v),
						children: showLogin ? "收起登录" : "粘贴 token 登录"
					})
				}), showLogin && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					style: {
						display: "flex",
						flexDirection: "column",
						gap: 6
					},
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							style: {
								fontSize: 12,
								color: C.labelSecondary
							},
							children: [
								"粘贴 Cookie、PowerShell 脚本、cURL 或裸 token，插件会自动提取登录凭据：",
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("br", {}),
								"① 浏览器登录 ",
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: { ...MONO },
									children: "agent.teleai.com.cn"
								}),
								" 后，在 Network 里复制 Cookie；也可复制请求的 cURL / PowerShell，",
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("b", { children: "整条粘贴" }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("br", {}),
								"② 或只复制含 ",
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: { ...MONO },
									children: "x-token="
								}),
								" / ",
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: { ...MONO },
									children: "operationToken="
								}),
								" 的 Cookie",
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("br", {}),
								"③ 或裸 X-Token（",
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: { ...MONO },
									children: "Em9xR4:eyJ…"
								}),
								"）"
							]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("textarea", {
							value: pasted,
							onChange: (e) => setPasted(e.target.value),
							placeholder: "粘贴 Cookie / PowerShell / cURL / 裸 X-Token 均可",
							rows: 4,
							style: {
								...INPUT,
								resize: "vertical"
							},
							disabled: busy
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							style: buttonStyle(true),
							disabled: busy,
							onClick: () => void submitToken(),
							children: "提交"
						})
					]
				})]
			})] }),
			signedIn && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				style: LABEL,
				children: "积分"
			}), wallet?.ok !== true ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				style: {
					fontSize: 12,
					color: C.error
				},
				children: wallet?.error ?? "读取中…"
			}) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: {
					display: "flex",
					flexDirection: "column",
					gap: 4
				},
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: {
							fontSize: 13,
							color: C.labelPrimary
						},
						children: [
							balance === void 0 ? "—" : fmt$1(balance),
							" 积分可用",
							balanceInfo?.plan !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: {
									color: C.labelSecondary,
									marginLeft: 8,
									fontSize: 12
								},
								children: balanceInfo.plan
							})
						]
					}),
					balanceInfo?.activities.map((a) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: {
							fontSize: 12,
							color: C.labelSecondary
						},
						children: [
							a.name,
							"：",
							a.remaining === void 0 ? "—" : fmt$1(a.remaining),
							a.total !== void 0 ? ` / ${fmt$1(a.total)}` : "",
							a.expireDays !== void 0 ? ` · ${a.expireDays} 天后过期` : ""
						]
					}, a.name)),
					wallet?.usage?.pointsUsed !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: {
							fontSize: 12,
							color: C.labelSecondary
						},
						children: [
							"今日消耗：",
							fmt$1(wallet.usage.pointsUsed),
							" 积分",
							wallet.usage.taskCount !== void 0 ? ` · ${fmt$1(wallet.usage.taskCount)} 任务` : "",
							wallet.usage.callCount !== void 0 ? ` · ${fmt$1(wallet.usage.callCount)} 对话` : "",
							wallet.usage.pointsAdded !== void 0 && wallet.usage.pointsAdded > 0 ? ` · 新增 ${fmt$1(wallet.usage.pointsAdded)}` : ""
						]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						style: {
							display: "flex",
							alignItems: "center",
							gap: 8,
							marginTop: 2
						},
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							style: buttonStyle(checkin?.claimed === false),
							disabled: busy || checkin?.claimed === true,
							onClick: () => void claim(),
							children: checkin?.claimed === true ? checkin.buttonText !== void 0 && checkin.buttonText !== "" ? checkin.buttonText : "今日已领" : checkin?.claimed === false ? "领取每日签到积分" : "查询签到状态"
						})
					})
				]
			})] }),
			/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [
				/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					style: LABEL,
					children: [
						"模型（可用 ",
						models.filter((m) => !m.disabled).length,
						" / ",
						models.length,
						"）"
					]
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					style: {
						display: "grid",
						gridTemplateColumns: "minmax(0, 1.5fr) minmax(0, 0.8fr) 0.9fr 0.9fr 0.6fr 0.7fr",
						columnGap: 8,
						alignItems: "center",
						fontSize: 12
					},
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							style: { ...TABLE_HEAD },
							children: "模型"
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							style: { ...TABLE_HEAD },
							children: "名称"
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							style: { ...TABLE_HEAD_RIGHT },
							children: "上下文"
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							style: { ...TABLE_HEAD_RIGHT },
							children: "输出"
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							style: {
								...TABLE_HEAD,
								textAlign: "center"
							},
							children: "图片"
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							style: { ...TABLE_HEAD_RIGHT },
							children: "积分"
						}),
						models.map((m) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: {
								display: "contents",
								cursor: busy ? "default" : "pointer"
							},
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
									style: {
										display: "flex",
										alignItems: "center",
										gap: 6,
										minWidth: 0
									},
									children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
										type: "checkbox",
										checked: !m.disabled,
										disabled: busy,
										onChange: (e) => void toggleModel(m.id, !e.target.checked)
									}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										style: {
											...MONO,
											color: m.disabled ? C.labelTertiary : C.labelPrimary,
											textDecoration: m.disabled ? "line-through" : "none",
											overflow: "hidden",
											textOverflow: "ellipsis",
											whiteSpace: "nowrap"
										},
										title: m.id,
										children: m.id
									})]
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: {
										color: m.disabled ? C.labelTertiary : C.labelPrimary,
										overflow: "hidden",
										textOverflow: "ellipsis",
										whiteSpace: "nowrap"
									},
									children: displayNameOf(m)
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: {
										...CELL_NUM,
										color: m.disabled ? C.labelTertiary : C.labelPrimary
									},
									children: formatWindow$1(m.contextWindow)
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: {
										...CELL_NUM,
										color: C.labelSecondary
									},
									children: formatWindow$1(m.maxTokens)
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: {
										textAlign: "center",
										color: m.supportsImages ? C.labelPrimary : C.labelTertiary,
										fontSize: 11
									},
									children: m.supportsImages ? "✓" : "—"
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: {
										...CELL_NUM,
										...MONO,
										color: C.labelSecondary
									},
									children: m.creditsRate > 0 ? `x${m.creditsRate}` : "免费"
								})
							]
						}, m.id))
					]
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					style: {
						fontSize: 11,
						color: C.labelTertiary,
						marginTop: 6
					},
					children: "取消勾选即从模型选择器移除；上下文为输入+输出总量（官方 API 不公布，1M 来自云电脑设置页）； 全部模型都可发图 —— 极速档原生读图，其余档位由官方视觉模型 vision-standard 转成文字描述后转交（同一张图只识别一次）； 积分按 tokens × 倍率计费，每天记得领签到积分。"
				})
			] })
		]
	});
}
// src/client/badge-styles.ts
/**
* 输入框徽标的样式。
*
* 只服务 `TeleAgentComposerBadge`：卡片那边继续用内联样式，这里单独一份是因为
* 按钮需要 `:hover` / `:disabled`，内联样式表达不了。类名统一 `tagx-` 前缀，
* 颜色全部走 DSH 主题变量，每个都带兜底值。
*/
const STYLE_ID = "dsh-teleagent-connect-badge-styles";
const CSS = {
	root: "tagx-badge-root",
	icon: "tagx-icon",
	button: "tagx-badge-button",
	buttonOpen: "tagx-badge-button-open",
	panel: "tagx-panel",
	head: "tagx-panel-head",
	title: "tagx-panel-title",
	close: "tagx-close",
	row: "tagx-row",
	rowLabel: "tagx-row-label",
	rowValue: "tagx-row-value",
	modelBox: "tagx-model-box",
	modelName: "tagx-model-name",
	modelMeta: "tagx-model-meta",
	hint: "tagx-hint",
	error: "tagx-error",
	loading: "tagx-loading",
	foot: "tagx-panel-foot"
};
const RULES = `
.tagx-badge-root { position: relative; display: inline-flex; align-items: center; gap: 6px; }
.tagx-icon { width: 16px; height: 16px; display: block; flex: none; box-sizing: border-box; }
.tagx-badge-button {
  display: inline-flex; align-items: center; justify-content: center;
  height: 24px; width: 24px; padding: 0; border-radius: 5px; cursor: pointer;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #5c5c5c);
  font-size: 12px; font-weight: 500;
}
.tagx-badge-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.14)); }
.tagx-badge-button-open { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.14)); }
.tagx-badge-button:disabled { opacity: .5; cursor: default; }
.tagx-panel {
  position: absolute; bottom: calc(100% + 8px); right: 0; z-index: 40;
  width: 300px; padding: 12px; border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, #ffffff);
  border: 1px solid var(--dsw-alias-border-l2, #e5e5e5);
  box-shadow: 0 8px 24px rgba(0,0,0,.28);
  color: var(--dsw-alias-label-primary, #1f1f1f);
  font-size: 12px; line-height: 1.5;
}
.tagx-panel-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
.tagx-panel-title { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary, #1f1f1f); }
.tagx-close {
  border: none; background: transparent; cursor: pointer; padding: 2px 4px; border-radius: 4px;
  color: var(--dsw-alias-label-tertiary, #8c8c8c); font-size: 14px; line-height: 1;
}
.tagx-close:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, #f5f5f5); }
.tagx-close:disabled { opacity: .5; cursor: default; }
.tagx-row { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; padding: 3px 0; }
.tagx-row-label { color: var(--dsw-alias-label-tertiary, #8c8c8c); }
.tagx-row-value { font-weight: 600; text-align: right; word-break: break-all; color: var(--dsw-alias-label-primary, #1f1f1f); }
.tagx-model-box {
  margin-top: 8px; padding: 8px 10px; border-radius: 8px;
  background: var(--dsw-alias-bg-layer-3, #f5f5f5);
}
.tagx-model-name { font-weight: 600; color: var(--dsw-alias-label-primary, #1f1f1f); word-break: break-all; }
.tagx-model-meta { font-size: 11px; color: var(--dsw-alias-label-tertiary, #8c8c8c); margin-top: 2px; }
.tagx-hint { font-size: 11px; color: var(--dsw-alias-label-tertiary, #8c8c8c); margin: 6px 0 0; }
.tagx-error { font-size: 12px; color: var(--dsw-alias-state-error-primary, #c4314b); margin: 0; }
.tagx-loading { font-size: 12px; color: var(--dsw-alias-label-tertiary, #8c8c8c); margin: 0; }
.tagx-panel-foot { margin-top: 8px; font-size: 11px; color: var(--dsw-alias-label-tertiary, #8c8c8c); }
`;
let injected = false;
/**
* 注入一次样式；重复调用无副作用。
*
* 已存在同名 `<style>` 时**重写内容**而不是直接返回：热重载后模块会重新求值，
* 但页面里的旧元素还在，直接返回就会让改过的 CSS 一直不生效。
*/
function ensureBadgeStyles() {
	if (injected) return;
	if (typeof document === "undefined") return;
	const existing = document.getElementById(STYLE_ID);
	if (existing !== null) {
		if (existing.textContent !== RULES) existing.textContent = RULES;
		injected = true;
		return;
	}
	const element = document.createElement("style");
	element.id = STYLE_ID;
	element.textContent = RULES;
	document.head.appendChild(element);
	injected = true;
}
// src/client/teleagent-icon.ts
/**
* TeleAgent 官方图标（64×64 PNG，data URI）。
*
* 直接内联而不是引用远端地址：DSH 前端由本地 webServer 提供，跨域拉
* cdn-ta.teleai.com.cn 会被浏览器拦；内联也没有额外的网络往返。
*
* 图是天翼星辰的蓝色「A」标。源图取自官方 CDN（logo-Q6wS6bcu.png），
* 缩放到 64×64 后内联。
*
* @module dsh-teleagent-connect/client/teleagent-icon
*/
const TELEAGENT_ICON_DATA_URI = "data:image/png;base64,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";
// src/client/TeleAgentComposerBadge.tsx
/** 本插件注册的 provider 路由。 */
const PROVIDER_ROUTE = "teleagent";
function humanLeft(ms) {
	if (ms <= 0) return "已过期";
	const days = Math.floor(ms / 864e5);
	if (days >= 1) return `${days} 天`;
	const hours = Math.floor(ms / 36e5);
	const minutes = Math.floor(ms % 36e5 / 6e4);
	return hours > 0 ? `${hours} 小时 ${minutes} 分` : `${minutes} 分`;
}
function fmt(n) {
	if (!Number.isFinite(n)) return "-";
	return `${n < 0 ? "-" : ""}${String(Math.trunc(Math.abs(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
}
function formatWindow(tokens) {
	if (!Number.isFinite(tokens) || tokens <= 0) return "-";
	if (tokens >= 1e6) {
		const millions = tokens / 1e6;
		return `${millions >= 10 ? Math.round(millions) : Number(millions.toFixed(1))}M`;
	}
	if (tokens % 1e3 === 0 && tokens < 1e5) return `${tokens / 1e3}K`;
	return tokens >= 1e3 ? fmt(tokens) : String(tokens);
}
async function getJson(path, signal) {
	const response = await fetch(path, {
		headers: { accept: "application/json" },
		credentials: "same-origin",
		cache: "no-store",
		...signal === void 0 ? {} : { signal }
	});
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	return await response.json();
}
/** 请求是否已被取消（独立函数：内联写法会让 tsc 把 aborted 收窄成 false）。 */
function abortedOf(signal) {
	return signal?.aborted === true;
}
function TeleAgentComposerBadge({ locked, directoryFor, sessionId }) {
	const [open, setOpen] = (0, react.useState)(false);
	const [status, setStatus] = (0, react.useState)(void 0);
	const [wallet, setWallet] = (0, react.useState)(void 0);
	const [busy, setBusy] = (0, react.useState)(false);
	const [error, setError] = (0, react.useState)(void 0);
	const [now, setNow] = (0, react.useState)(() => Date.now());
	const root = (0, react.useRef)(null);
	const panelId = (0, react.useId)();
	(0, react.useEffect)(() => {
		ensureBadgeStyles();
	}, []);
	const directory = sessionId === void 0 ? void 0 : directoryFor?.(sessionId);
	const current = (0, react.useSyncExternalStore)((0, react.useCallback)((listener) => directory?.subscribe(listener) ?? (() => void 0), [directory]), (0, react.useCallback)(() => directory?.getSnapshot()?.current ?? null, [directory]));
	const mine = current?.provider === PROVIDER_ROUTE;
	(0, react.useEffect)(() => {
		if (!mine) setOpen(false);
	}, [mine]);
	const load = (0, react.useCallback)(async (signal) => {
		setBusy(true);
		setError(void 0);
		try {
			const value = await getJson("/api/teleagent/status", signal);
			if (abortedOf(signal)) return;
			setStatus(value);
			setNow(Date.now());
			if (value.signedIn) {
				const walletJson = await getJson("/api/teleagent/wallet", signal).catch(() => void 0);
				if (abortedOf(signal)) return;
				setWallet(walletJson?.ok === true ? {
					balance: walletJson.balance,
					usage: walletJson.usage,
					checkin: walletJson.checkin
				} : void 0);
			} else setWallet(void 0);
		} catch (failure) {
			if (abortedOf(signal)) return;
			setError(failure instanceof Error ? failure.message : String(failure));
		} finally {
			if (!abortedOf(signal)) setBusy(false);
		}
	}, []);
	(0, react.useEffect)(() => {
		if (!open) return;
		const controller = new AbortController();
		load(controller.signal);
		return () => {
			controller.abort();
		};
	}, [open, load]);
	(0, react.useEffect)(() => {
		if (!open) return;
		const onPointerDown = (event) => {
			if (root.current !== null && !root.current.contains(event.target)) setOpen(false);
		};
		const onKeyDown = (event) => {
			if (event.key === "Escape") setOpen(false);
		};
		document.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [open]);
	if (!mine) return null;
	const modelId = current?.model;
	const model = status?.models.find((item) => item.id === modelId);
	const signedIn = status?.signedIn === true;
	const left = status?.expiresAt === void 0 ? 0 : status.expiresAt - now;
	const balance = wallet?.balance?.balance;
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
		className: CSS.root,
		ref: root,
		children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
			type: "button",
			className: open ? `${CSS.button} ${CSS.buttonOpen}` : CSS.button,
			"aria-label": "TeleAgent 状态",
			"aria-expanded": open,
			"aria-controls": open ? panelId : void 0,
			title: "TeleAgent · 账号与积分",
			disabled: locked === true,
			onClick: () => setOpen((value) => !value),
			children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("img", {
				className: CSS.icon,
				src: TELEAGENT_ICON_DATA_URI,
				alt: "",
				"aria-hidden": "true"
			})
		}), open ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
			className: CSS.panel,
			id: panelId,
			role: "dialog",
			"aria-label": "TeleAgent 状态",
			children: [
				/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					className: CSS.head,
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						className: CSS.title,
						children: "天翼星辰 TeleAgent"
					}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						className: CSS.close,
						"aria-label": "刷新",
						title: "刷新",
						disabled: busy,
						onClick: () => void load(),
						children: busy ? "…" : "↻"
					})]
				}),
				error !== void 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
					className: CSS.error,
					children: error
				}) : null,
				status === void 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
					className: CSS.loading,
					children: "读取中…"
				}) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: CSS.row,
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							className: CSS.rowLabel,
							children: "账号"
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							className: CSS.rowValue,
							children: signedIn ? status.accountName !== void 0 && status.accountName !== "" ? status.accountName : "已登录" : "未登录"
						})]
					}),
					signedIn ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: CSS.row,
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							className: CSS.rowLabel,
							children: "token"
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
							className: CSS.rowValue,
							children: ["剩余 ", humanLeft(left)]
						})]
					}) : null,
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: CSS.row,
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							className: CSS.rowLabel,
							children: "积分"
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
							className: CSS.rowValue,
							children: [balance === void 0 ? "-" : fmt(balance), wallet?.checkin?.claimed === false ? " · 签到可领" : ""]
						})]
					}),
					wallet?.usage?.pointsUsed !== void 0 ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: CSS.row,
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							className: CSS.rowLabel,
							children: "今日消耗"
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
							className: CSS.rowValue,
							children: [
								fmt(wallet.usage.pointsUsed),
								" 积分",
								wallet.usage.taskCount !== void 0 ? ` · ${fmt(wallet.usage.taskCount)} 任务` : "",
								wallet.usage.pointsAdded !== void 0 && wallet.usage.pointsAdded > 0 ? ` · 领 ${fmt(wallet.usage.pointsAdded)}` : ""
							]
						})]
					}) : null,
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: CSS.modelBox,
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: CSS.modelName,
							children: modelId ?? "未知模型"
						}), model === void 0 ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: CSS.modelMeta,
							children: [
								"上下文 ",
								formatWindow(model.contextWindow),
								" · 输出 ",
								formatWindow(model.maxTokens),
								model.supportsImages ? " · 图片" : "",
								model.creditsRate > 0 ? ` · 积分 x${model.creditsRate}` : ""
							]
						})]
					}),
					signedIn ? null : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: CSS.hint,
						children: "未登录：到设置 → 插件 → TeleAgent 粘贴 token。"
					})
				] }),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
					className: CSS.foot,
					children: "直连天翼星辰网关 · 积分按 tokens × 倍率计费 · 每日可领签到积分"
				})
			]
		}) : null]
	});
}
// src/client/index.tsx
const name = "dsh-teleagent-connect-client";
const inject = ["slots"];
function apply(ctx) {
	const scope = ctx;
	try {
		scope.slots.inject("plugins.bundle.config", () => scope.slots.register({
			name: "plugins.bundle.config",
			key: "dsh-teleagent-connect"
		}, () => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(TeleAgentCard, {})));
	} catch (error) {
		console.error("[dsh-teleagent-connect] client card failed to load:", error);
	}
	try {
		scope.inject(["slots", "modelDirectories"], (inner) => {
			const directories = inner.modelDirectories;
			inner.slots.inject("conversation.input.right", () => inner.slots.register({
				name: "conversation.input.right",
				id: "dsh-teleagent-connect:status",
				order: 110,
				inject: () => ({ ...directories === void 0 ? {} : { directoryFor: (sessionId) => directories.directoryFor(sessionId).store } })
			}, TeleAgentComposerBadge));
		});
	} catch (error) {
		console.error("[dsh-teleagent-connect] composer badge failed to load:", error);
	}
}
exports.TELEAGENT_ICON_DATA_URI = TELEAGENT_ICON_DATA_URI;
exports.TeleAgentCard = TeleAgentCard;
exports.apply = apply;
exports.inject = inject;
exports.name = name;

    return module.exports;
  }
});
