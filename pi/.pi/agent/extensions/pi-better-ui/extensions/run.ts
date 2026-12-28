import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { formatDuration, formatTokenPair } from "./format.ts";
import type { View } from "./view.ts";

type Totals = { input: number; output: number; generationMs: number };
type Sample = { at: number; output: number; estimated: boolean };

function addUsage(totals: Totals, message: AssistantMessage) {
	totals.input += message.usage.input;
	totals.output += message.usage.output;
	totals.generationMs += message.durationMs ?? 0;
}

function caption(elapsed: number, totals: Totals): string {
	const duration = formatDuration(elapsed);
	if (!totals.input && !totals.output) return duration;
	const seconds = (totals.generationMs || elapsed) / 1000;
	const speed = seconds > 0 && totals.output > 0 ? ` · ~${Math.round(totals.output / seconds)} tok/s` : "";
	return `${duration} · ${formatTokenPair(totals.input, totals.output)}${speed}`;
}

export default function trackRun(pi: ExtensionAPI, view: View) {
	const captions = new Map<number, string>();
	let run: (Totals & { start: number; streamed: number; samples: Sample[] }) | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;

	const replay = (_event: unknown, ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		captions.clear();
		let totals: Totals | undefined;
		let start = 0;
		let end = 0;
		let last: number | undefined;
		const finish = () => {
			if (last !== undefined && totals) captions.set(last, caption(end - start, totals));
		};
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "message") continue;
			const message = entry.message;
			if (message.role === "user") {
				finish();
				totals = { input: 0, output: 0, generationMs: 0 };
				start = Date.parse(entry.timestamp);
				last = undefined;
			}
			if (!totals) continue;
			end = Date.parse(entry.timestamp);
			if (message.role === "assistant") {
				last = message.timestamp;
				addUsage(totals, message);
			}
		}
		finish();
		view.redraw();
	};

	const stop = () => {
		clearInterval(timer);
		timer = undefined;
		run = undefined;
	};

	pi.on("session_start", replay);
	pi.on("session_tree", replay);
	pi.on("session_shutdown", stop);

	pi.on("agent_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		stop();
		run = { start: Date.now(), input: 0, output: 0, generationMs: 0, streamed: 0, samples: [] };
		const update = () => {
			if (!run) return;
			const now = Date.now();
			const last = run.samples.at(-1);
			const first = run.samples.find((sample) => now - sample.at <= 3000);
			let speed = "";
			if (first && last && now - last.at < 2000 && last.at - first.at >= 500 && last.output > first.output) {
				const rate = Math.round((last.output - first.output) * 1000 / (last.at - first.at));
				speed = ` · ${ctx.ui.theme.fg("accent", `${first.estimated || last.estimated ? "~" : ""}${rate} tok/s`)}`;
			}
			const stats = `${formatDuration(now - run.start)} · ${formatTokenPair(run.input, run.output + run.streamed)}`;
			ctx.ui.setWorkingMessage(`Working… · ${ctx.ui.theme.fg("dim", stats)}${speed}`);
		};
		update();
		timer = setInterval(update, 500);
	});

	pi.on("message_update", ({ message }) => {
		if (!run || message.role !== "assistant") return;
		const at = Date.now();
		const reported = message.usage.output;
		const characters = message.content.reduce((count, part) => count + (part.type === "text" ? part.text.length : part.type === "thinking" ? part.thinking.length : 0), 0);
		run.streamed = reported || Math.round(characters / 4);
		const sample = { at, output: run.output + run.streamed, estimated: !reported };
		if (run.samples.at(-1)?.at === at) run.samples.pop();
		run.samples.push(sample);
		while (run.samples.length > 64 || run.samples[0].at < at - 3000) run.samples.shift();
	});

	pi.on("message_end", ({ message }) => {
		if (!run || message.role !== "assistant") return;
		addUsage(run, message);
		run.streamed = 0;
	});

	pi.on("agent_end", ({ messages }, ctx) => {
		if (!run) return;
		const last = messages.findLast((message) => message.role === "assistant");
		if (last?.role === "assistant") captions.set(last.timestamp, caption(Date.now() - run.start, run));
		stop();
		ctx.ui.setWorkingMessage();
		view.redraw();
	});

	return (timestamp: number) => captions.get(timestamp);
}
