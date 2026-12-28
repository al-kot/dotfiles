import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatResetTime, formatTokenPair, formatTokens } from "./format.ts";
import { type Quota, trackQuota } from "./quota.ts";
import type { View } from "./view.ts";

const BAR_WIDTH = 20;
const MIN_BAR_WIDTH = 5;

export default function installFooter(pi: ExtensionAPI, view: View) {
	const redraw = () => view.redraw(false);
	const getQuota = trackQuota(pi, redraw);
	let totals = { cost: 0, input: 0, output: 0 };
	let usage: ReturnType<NonNullable<View["ctx"]>["getContextUsage"]>;

	const refresh = () => {
		const ctx = view.ctx;
		if (!ctx) return;
		totals = { cost: 0, input: 0, output: 0 };
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			totals.cost += entry.message.usage.cost.total;
			totals.input += entry.message.usage.input;
			totals.output += entry.message.usage.output;
		}
		usage = ctx.getContextUsage();
		redraw();
	};

	pi.on("thinking_level_select", redraw);
	pi.on("model_select", refresh);
	pi.on("message_end", refresh);
	pi.on("session_tree", refresh);
	pi.on("session_compact", refresh);

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		ctx.ui.setFooter((tui, theme, footerData) => {
			view.attach(tui);
			const stopBranch = footerData.onBranchChange(redraw);
			let quotaTimer: ReturnType<typeof setTimeout> | undefined;
			return {
				dispose() {
					stopBranch();
					clearTimeout(quotaTimer);
				},
				invalidate() {},
				render(width: number) {
					const used = usage?.tokens ?? 0;
					const limit = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
					const percent = Math.max(0, Math.min(100, usage?.percent ?? (limit ? 100 * used / limit : 0)));
					const barColor = percent >= 80 ? "error" : percent >= 50 ? "warning" : "success";
					const context = (size: number) => {
						const filled = Math.round(percent * size / 100);
						const bar = theme.fg(barColor, "█".repeat(filled)) + theme.fg("dim", "░".repeat(size - filled));
						return theme.fg("muted", "[") + bar + theme.fg("muted", "] ") +
							theme.fg("mdCode", `${formatTokens(used)}/${formatTokens(limit)}`) + theme.fg(barColor, ` (${percent.toFixed(0)}%)`);
					};
					const thinking = ctx.model?.reasoning ? theme.fg("muted", ` · ${pi.getThinkingLevel()}`) : "";
					const model = theme.fg("accent", ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no model") + thinking;
					const branch = footerData.getGitBranch();
					const git = theme.fg("mdLink", branch ? `⎇ ${branch}` : "no git");
					const tokens = totals.input || totals.output ? theme.fg("muted", formatTokenPair(totals.input, totals.output)) : "";
					const cost = totals.cost || ctx.model?.cost.input || ctx.model?.cost.output ? theme.fg("success", `$${totals.cost.toFixed(3)}`) : "";
					const quota = getQuota();
					let quotaText = "";
					if (quota) {
						const now = Date.now();
						const display = (window: Quota["fiveHour"], fallback: string) => {
							const label = window?.resetAt === undefined ? fallback : formatResetTime(window.resetAt - now);
							return `${label} ${window ? `${window.remaining}%` : "--"}`;
						};
						const remaining = Math.min(quota.fiveHour?.remaining ?? 100, quota.week?.remaining ?? 100);
						const color = remaining <= 20 ? "error" : quota.stale || remaining <= 50 ? "warning" : "success";
						quotaText = theme.fg(color, `${display(quota.fiveHour, "5h")} · ${display(quota.week, "wk")}${quota.stale ? " stale" : ""}`);
						const delays = [quota.fiveHour?.resetAt, quota.week?.resetAt].flatMap((at) => at !== undefined && at > now ? [at - now] : []);
						if (delays.length && !quotaTimer) {
							quotaTimer = setTimeout(() => {
								quotaTimer = undefined;
								redraw();
							}, Math.min(60_000, ...delays));
							quotaTimer.unref?.();
						}
					}
					const sep = theme.fg("dim", " │ ");
					const status = (size: number) => [model, git, context(size), tokens, cost].filter(Boolean).join(sep);
					const suffix = quotaText ? sep + quotaText : "";
					const available = width - visibleWidth(suffix);
					if (available <= 0) return [truncateToWidth(quotaText, width)];
					const overflow = Math.max(0, visibleWidth(status(BAR_WIDTH)) - available);
					return [truncateToWidth(status(Math.max(MIN_BAR_WIDTH, BAR_WIDTH - overflow)), available) + suffix];
				},
			};
		});
		refresh();
	});
}
