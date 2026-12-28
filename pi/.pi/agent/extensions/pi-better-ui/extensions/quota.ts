import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type QuotaWindow = { remaining: number; resetAt: number | undefined };
export type Quota = { fiveHour?: QuotaWindow; week?: QuotaWindow; stale?: boolean };

type Model = NonNullable<ExtensionContext["model"]>;
type QuotaProvider = "openai-codex" | "openai";
type Sample = { quota: Quota; at: number };
type ActiveModel = { ctx: ExtensionContext; model: Model };
type CodexSelection = ActiveModel & { provider: "openai-codex"; sample?: Sample & { account?: string }; cancel?: () => void };
type Selection = CodexSelection | (ActiveModel & { provider: "openai"; sample?: Sample });

const POLL_MS = 60_000;
const TIMEOUT_MS = 10_000;
const POLL_STALE_MS = 2 * POLL_MS;
const HEADER_STALE_MS = 30 * 60_000;
const MAX_TIMER_MS = 2_147_483_647;
const USAGE_ENDPOINT = "https://chatgpt.com/backend-api/wham/usage";

const record = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

function isNativeCodexUrl(value: unknown): boolean {
	if (typeof value !== "string") return false;
	try {
		const url = new URL(value);
		return url.origin === "https://chatgpt.com" && !url.username && !url.password;
	} catch {
		return false;
	}
}

function isOfficialOpenAiUrl(value: unknown): boolean {
	if (typeof value !== "string") return false;
	try {
		const url = new URL(value);
		return (
			url.origin === "https://api.openai.com" &&
			url.pathname.replace(/\/+$/, "") === "/v1" &&
			!url.username &&
			!url.password &&
			!url.search &&
			!url.hash
		);
	} catch {
		return false;
	}
}

function hasRoute(ctx: ExtensionContext, model: Model, provider: QuotaProvider): boolean {
	try {
		if (ctx.model !== model || model.provider !== provider) return false;
		if (provider === "openai-codex" && model.api !== "openai-codex-responses") return false;
		const validUrl = provider === "openai-codex" ? isNativeCodexUrl : isOfficialOpenAiUrl;
		if (!validUrl(model.baseUrl)) return false;
		const registered = ctx.modelRegistry.getProvider(provider);
		return registered?.id === provider && validUrl(registered.baseUrl);
	} catch {
		return false;
	}
}

function accountId(token: string): string | undefined {
	try {
		const payload = record(JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")));
		const id = record(payload?.["https://api.openai.com/auth"])?.chatgpt_account_id;
		return typeof id === "string" && /^[a-zA-Z0-9_-]{1,256}$/.test(id) ? id : undefined;
	} catch {
		return undefined;
	}
}

function milliseconds(value: unknown): number | undefined {
	return typeof value === "number" && value >= 0 && Number.isSafeInteger(value * 1000) ? value * 1000 : undefined;
}

function parseQuota(value: unknown, now: number): Quota | undefined {
	const limits = record(record(value)?.rate_limit);
	if (!limits) return undefined;
	const quota: Quota = {};
	for (const raw of [limits.primary_window, limits.secondary_window]) {
		const window = record(raw);
		if (!window) continue;
		const used = window.used_percent;
		if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) continue;
		const key = window.limit_window_seconds === 18_000 ? "fiveHour" : window.limit_window_seconds === 604_800 ? "week" : undefined;
		if (!key) continue;
		const delay = milliseconds(window.reset_after_seconds);
		const resetAt = milliseconds(window.reset_at) ?? (delay === undefined ? undefined : now + delay);
		quota[key] = { remaining: Math.round(100 - used), resetAt };
	}
	return quota.fiveHour !== undefined || quota.week !== undefined ? quota : undefined;
}

function parseQuotaHeaders(headers: Record<string, string>): Quota | undefined {
	const lower = new Map<string, string>();
	for (const [name, value] of Object.entries(headers)) {
		if (typeof value === "string") lower.set(name.toLowerCase(), value);
	}
	const number = (raw: string | undefined, integer: boolean): number | undefined => {
		if (raw === undefined || !(integer ? /^\d+$/ : /^\d+(?:\.\d+)?$/).test(raw.trim())) return undefined;
		const parsed = Number(raw);
		return Number.isFinite(parsed) ? parsed : undefined;
	};
	const quota: Quota = {};
	for (const window of ["primary", "secondary"] as const) {
		const used = number(lower.get(`x-codex-${window}-used-percent`), false);
		if (used === undefined || used > 100) continue;
		const minutes = number(lower.get(`x-codex-${window}-window-minutes`), true);
		const key = minutes === 300 ? "fiveHour" : minutes === 10_080 ? "week" : undefined;
		if (!key) continue;
		const resetAt = milliseconds(number(lower.get(`x-codex-${window}-reset-at`), true));
		quota[key] = { remaining: Math.round(100 - used), resetAt };
	}
	return quota.fiveHour !== undefined || quota.week !== undefined ? quota : undefined;
}

function retryDelay(value: string | null): number {
	if (!value) return POLL_MS;
	const seconds = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : undefined;
	const delay = seconds === undefined ? Date.parse(value) - Date.now() : seconds * 1000;
	return Number.isFinite(delay) ? Math.max(POLL_MS, delay) : POLL_MS;
}

/** Tracks subscription quota for the active, supported OpenAI route. */
export function trackQuota(pi: ExtensionAPI, redraw: () => void): () => Quota | undefined {
	let selection: Selection | undefined;

	const schedule = (current: CodexSelection, at: number) => {
		const timer = setTimeout(() => {
			if (selection !== current) return;
			if (performance.now() < at) schedule(current, at);
			else void poll(current);
		}, Math.min(MAX_TIMER_MS, Math.ceil(at - performance.now())));
		timer.unref?.();
		current.cancel = () => clearTimeout(timer);
	};

	const poll = async (current: CodexSelection) => {
		current.cancel = undefined;
		const { ctx, model, provider } = current;
		if (!hasRoute(ctx, model, provider)) return;

		const controller = new AbortController();
		const deadline = performance.now() + TIMEOUT_MS;
		const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
		timeout.unref?.();
		current.cancel = () => controller.abort();
		const aborted = new Promise<void>((resolve) => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
		const live = () => {
			if (performance.now() >= deadline) controller.abort();
			return selection === current && !controller.signal.aborted && hasRoute(ctx, model, provider);
		};
		let delay = POLL_MS;
		try {
			// Auth lookup cannot be aborted; race it as part of the poll and ignore late results.
			await Promise.race([
				aborted,
				(async () => {
					let token: string | undefined;
					try {
						const result = await ctx.modelRegistry.getProviderAuth(provider);
						if (!live()) return;
						const auth = result?.auth;
						const endpoint = auth?.baseUrl;
						if (auth && (endpoint === undefined || isNativeCodexUrl(endpoint))) token = auth.apiKey;
					} catch {
						if (!live()) return;
					}
					if (typeof token !== "string" || !token) {
						current.sample = undefined;
						return;
					}
					const account = accountId(token);
					if (current.sample && (!account || account !== current.sample.account)) {
						current.sample = undefined;
						redraw();
					}
					if (!live()) return;
					const response = await fetch(USAGE_ENDPOINT, {
						headers: {
							Authorization: `Bearer ${token}`,
							Accept: "application/json",
							originator: "pi",
							...(account ? { "ChatGPT-Account-Id": account } : {}),
						},
						redirect: "error",
						signal: controller.signal,
					});
					const accept = live();
					if (!accept || !response.ok) {
						void response.body?.cancel().catch(() => {});
						if (!accept) return;
						if (response.status === 401 || response.status === 403) {
							current.sample = undefined;
						} else if (response.status === 429) {
							delay = retryDelay(response.headers.get("retry-after"));
						}
						return;
					}
					const body: unknown = await response.json();
					if (!live()) return;
					const at = Date.now();
					const quota = parseQuota(body, at);
					if (quota) current.sample = { quota, at, account };
				})(),
			]);
		} catch {
			// Network or parsing failures do not replace a previous sample.
		} finally {
			clearTimeout(timeout);
			if (selection === current) {
				current.cancel = undefined;
				if (hasRoute(ctx, model, provider)) {
					schedule(current, performance.now() + delay);
					redraw();
				}
			}
		}
	};

	const select = (ctx?: ExtensionContext) => {
		const previous = selection;
		selection = undefined;
		if (previous?.provider === "openai-codex") previous.cancel?.();

		const model = ctx?.hasUI ? ctx.model : undefined;
		const provider = model?.provider;
		if (ctx && model && (provider === "openai-codex" || provider === "openai") && hasRoute(ctx, model, provider)) {
			const current: Selection = { ctx, model, provider };
			selection = current;
			if (current.provider === "openai-codex") void poll(current);
		}
		if (previous?.sample) redraw();
	};

	pi.on("session_start", async (_event, current) => select(current));
	pi.on("model_select", async (_event, current) => select(current));
	pi.on("session_shutdown", async () => select());
	pi.on("after_provider_response", async (event, ctx) => {
		if (selection?.provider !== "openai" || !hasRoute(ctx, selection.model, "openai")) return;
		const quota = parseQuotaHeaders(event.headers);
		if (!quota) return;
		selection.sample = { quota, at: Date.now() };
		redraw();
	});

	return () => {
		if (!selection?.sample || !hasRoute(selection.ctx, selection.model, selection.provider)) return undefined;
		const { quota, at } = selection.sample;
		const now = Date.now();
		const maxAge = selection.provider === "openai-codex" ? POLL_STALE_MS : HEADER_STALE_MS;
		const resetAt = Math.min(quota.fiveHour?.resetAt ?? Infinity, quota.week?.resetAt ?? Infinity);
		return { ...quota, stale: now - at >= maxAge || now >= resetAt };
	};
}
