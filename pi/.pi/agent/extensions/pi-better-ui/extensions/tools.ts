import {
	CustomMessageComponent,
	ExtensionRunner,
	highlightCode,
	ToolExecutionComponent,
	type AgentToolResult,
	type ExtensionAPI,
	type ExtensionContext,
	type MessageEndEvent,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { type Component, MouseRegion, stripTerminalSequences, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { DiffView, fileDiff } from "./diff-view.ts";
import { createSourceHighlighter } from "./source-highlight.ts";
import { type View, thinkingKey } from "./view.ts";

const isSubagent = (name: string) => /^subagents?$|^subagent[-_]/.test(name);
const REPLY_ENTRY = "subagent_supervisor_reply";
const DOT = "●";
const COLLAPSED_CALL_LINES = 5;

type Assistant = Extract<MessageEndEvent["message"], { role: "assistant" }>;
type ToolResult = Extract<MessageEndEvent["message"], { role: "toolResult" }>;
type Result = AgentToolResult<unknown>;
const resultText = (result: Result) => result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
type ClickOverride = { open: boolean; generation: number };

type Thinking = { type: "thinking"; text: string; click?: ClickOverride };
type Notice = { type: "notice"; label: string; text: string; click?: ClickOverride };
type NoticeContent = string | readonly { type: string; text?: string }[];

function noticeText(content: NoticeContent): string {
	const text = typeof content === "string" ? content : content.flatMap((part) => part.type === "text" ? [part.text ?? ""] : []).join("\n");
	return stripTerminalSequences(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").trim();
}

function noticeLabel(name: string, details: unknown, text: string): string {
	const agent = asArgs(details).agent;
	if (name === REPLY_ENTRY) return `Reply to ${typeof agent === "string" ? noticeText(agent) : "subagent"}`;
	if (name === "subagent_supervisor_request" && typeof agent === "string") return `${noticeText(agent)} needs a decision`;
	return text.split("\n", 1)[0] || name.replace(/[-_]/g, " ");
}
interface Call {
	type: "call";
	name: string;
	id: string;
	args: Record<string, unknown>;
	started?: boolean;
	final?: { result: Result; error: boolean };
	latestLine?: string;
	click?: ClickOverride;
	source?: { colors: Theme["colors"]; ready: boolean; lines: string[] | undefined };
	diff?: ReturnType<typeof fileDiff>;
	diffView?: { colors: Theme["colors"]; component: DiffView };
}
type Member = Thinking | Call | Notice;
interface Group {
	firstId: string;
	members: Member[];
	startedAt?: number;
	click?: ClickOverride & { outputGeneration: number };
	ranges?: { start: number; end: number; member: Member }[];
}

// Use Pi's rendered components without the outer tool box.
type HostRow = {
	toolCallId: string;
	expanded: boolean;
	argsPending: boolean;
	callRendererComponent?: Component;
	resultRendererComponent?: Component;
	imageComponents: Component[];
	createCallFallback(): Component;
	createResultFallback(): Component | undefined;
	updateDisplay(): void;
};
const hostRow = (component: ToolExecutionComponent) => component as unknown as HostRow;
const asArgs = (args: unknown) => args && typeof args === "object" ? args as Record<string, unknown> : {};
const isFileTool = (name: string): name is "edit" | "write" => name === "edit" || name === "write";
const isBlank = (line: string) => !stripTerminalSequences(line).trim();

function withoutBackground(line: string): string {
	return line.replace(/\x1b\[([\d;:]+)m/g, (sequence, codes: string) => {
		const parts = codes.split(";");
		const keep: string[] = [];
		for (let i = 0; i < parts.length;) {
			const code = Number(parts[i].split(":", 1)[0]);
			// Color values can look like background codes. Read each extended color as one unit.
			let count = 1;
			if (/^(38|48|58)$/.test(parts[i])) {
				if (parts[i + 1] === "2") count = 5;
				if (parts[i + 1] === "5") count = 3;
			}
			if (!(code >= 40 && code <= 49) && !(code >= 100 && code <= 107)) {
				keep.push(...parts.slice(i, i + count));
			}
			i += count;
		}
		if (keep.length === parts.length) return sequence;
		return keep.length ? `\x1b[${keep.join(";")}m` : "";
	});
}

function groupTitle(group: Group, theme: Theme, tree: boolean): string {
	const counts = new Map<string, number>();
	let failed = 0;
	let running = false;
	for (const m of group.members) {
		if (m.type === "thinking") continue;
		const name = m.type === "notice" ? "subagent notice" : m.name;
		counts.set(name, (counts.get(name) ?? 0) + 1);
		if (m.type === "notice") continue;
		if (!m.final) running = true;
		if (m.final?.error) failed++;
	}
	const title = [...counts].map(([name, count]) => `${name} ${count}`).join(", ");
	const mark = failed ? theme.fg("error", `${DOT} `) : tree ? theme.fg(running ? "accent" : "success", `${DOT} `) : "  ";
	const seconds = tree && running && group.startedAt !== undefined ? theme.fg("dim", ` · ${Math.round((Date.now() - group.startedAt) / 1000)}s`) : "";
	return mark + theme.fg(tree ? "toolTitle" : running ? "accent" : "dim", title + (running ? "…" : ""))
		+ seconds + (failed ? theme.fg("error", ` · ${failed} failed`) : "");
}

export default function installTools(pi: ExtensionAPI, view: View) {
	const groupById = new Map<string, Group>();
	const callById = new Map<string, Call>();
	const rows = new Map<string, { row: HostRow; expanded: boolean }>();
	const running = new Set<string>();
	let timer: ReturnType<typeof setInterval> | undefined;
	let current: Group | undefined;
	let pending: Thinking[] = [];
	let pendingKeys: string[] = [];
	const highlighter = createSourceHighlighter(() => view.redraw());

	const sourceLines = (call: Call, theme: Theme) => {
		const { name, args } = call;
		if (name !== "bash" && name !== "codemode") return;
		const source = name === "bash" ? args.command : args.code;
		if (typeof source !== "string" || !source.trim() || source.length > 8000) return;
		const ready = highlighter.ready;
		if (call.source?.colors === theme.colors && call.source.ready === ready) return call.source.lines;
		const text = (name === "codemode" ? source.trimEnd() : source).replace(/\r/g, "").replace(/\t/g, "   ");
		const lines = highlighter.highlight(text, name, theme) ?? (name === "bash" ? highlightCode(text, "bash") : undefined);
		if (name === "bash" && args.timeout && lines?.length) lines[lines.length - 1] += theme.fg("muted", ` (timeout ${args.timeout}s)`);
		call.source = { colors: theme.colors, ready, lines };
		return lines;
	};

	const boundary = () => {
		current = undefined;
		pending = [];
		pendingKeys = [];
	};

	const addNotice = (id: string, name: string, content: NoticeContent, details: unknown) => {
		const existing = groupById.get(id);
		if (existing) return existing;
		const text = noticeText(content);
		current ??= { firstId: id, members: [] };
		current.members.push({ type: "notice", label: noticeLabel(name, details, text), text });
		groupById.set(id, current);
		return current;
	};
	const liveNotice = (id: string, name: string, content: NoticeContent, details: unknown) => {
		const group = groupById.get(id);
		if (group) return group;
		queueMicrotask(() => view.redraw());
		return addNotice(id, name, content, details);
	};

	// The same source-order walk drives both the finalized live message and the kept history.
	const scanAssistant = (message: Assistant, history?: Map<string, ToolResult>) => {
		if (message.stopReason === "aborted" || message.stopReason === "error") {
			boundary();
			return;
		}
		for (const [index, part] of message.content.entries()) {
			if (part.type === "text" && part.text.trim()) {
				boundary();
			} else if (part.type === "thinking" && part.thinking.trim()) {
				const text = part.thinking.trim();
				const key = thinkingKey(message, index);
				const members = current?.members ?? pending;
				const last = members.at(-1);
				if (last?.type === "thinking") last.text += `\n\n${text}`;
				else members.push({ type: "thinking", text });
				if (current) view.thinking.hosted.add(key);
				else pendingKeys.push(key);
			} else if (part.type === "toolCall") {
				const result = history?.get(part.id);
				if (history && !result) {
					boundary();
					continue;
				}
				if (!current) {
					current = { firstId: part.id, members: pending };
					for (const key of pendingKeys) view.thinking.hosted.add(key);
					pending = [];
					pendingKeys = [];
				}
				const call: Call = { type: "call", name: part.name, id: part.id, args: asArgs(part.arguments) };
				if (result) {
					call.final = { result: { content: result.content, details: result.details }, error: result.isError };
				}
				current.members.push(call);
				groupById.set(part.id, current);
				callById.set(part.id, call);
			}
		}
	};

	const stopTimer = () => {
		if (timer !== undefined) clearInterval(timer);
		timer = undefined;
	};
	const reset = () => {
		boundary();
		groupById.clear();
		callById.clear();
		view.thinking.hosted.clear();
		running.clear();
		stopTimer();
	};
	const rebuild = (_event: unknown, ctx: ExtensionContext) => {
		reset();
		if (!ctx.hasUI) return;
		const entries = ctx.sessionManager.buildContextEntries();
		const results = new Map<string, ToolResult>();
		for (const entry of entries) {
			if (entry.type === "message" && entry.message.role === "toolResult") results.set(entry.message.toolCallId, entry.message);
		}
		for (const entry of entries) {
			if (entry.type === "message" && entry.message.role === "assistant") scanAssistant(entry.message, results);
			else if (entry.type === "custom_message" && entry.display && isSubagent(entry.customType)) addNotice(`notice:${entry.id}`, entry.customType, entry.content, entry.details);
			else if (entry.type === "custom" && entry.customType === REPLY_ENTRY) addNotice(`notice:${entry.id}`, REPLY_ENTRY, String(asArgs(entry.data).message ?? ""), entry.data);
			else if (entry.type === "compaction" || entry.type === "branch_summary" || entry.type === "custom_message"
				|| (entry.type === "message" && entry.message.role === "user")) boundary();
		}
		boundary();
		for (const id of rows.keys()) if (!callById.has(id)) rows.delete(id);
		view.redraw();
	};

	pi.on("session_start", rebuild);
	pi.on("session_tree", rebuild);
	pi.on("session_compact", rebuild);
	pi.on("session_shutdown", () => {
		reset();
		rows.clear();
		highlighter.dispose();
	});
	pi.on("message_end", ({ message }, ctx) => {
		if (!ctx.hasUI) return;
		if (message.role === "assistant") scanAssistant(message);
		else if (message.role === "user" || message.role === "custom") boundary();
	});
	pi.on("tool_execution_start", ({ toolCallId, parentToolCallId }) => {
		const call = !parentToolCallId && callById.get(toolCallId);
		if (!call) return;
		call.started = true;
		const group = groupById.get(toolCallId)!;
		group.startedAt ??= Date.now();
		running.add(toolCallId);
		timer ??= setInterval(() => view.redraw(), 1000);
	});
	pi.on("tool_execution_update", ({ toolCallId, parentToolCallId, partialResult }) => {
		const call = !parentToolCallId && callById.get(toolCallId);
		if (!call || !partialResult) return;
		if (call.name === "bash") {
			call.latestLine = resultText(partialResult).split("\n")
				.map((line) => (stripTerminalSequences(line).split("\r").filter((part) => part.trim()).at(-1) ?? "").replace(/[\x00-\x1f\x7f]/g, " ").trim())
				.filter(Boolean).at(-1);
		}
	});
	pi.on("tool_execution_end", ({ toolCallId, parentToolCallId, result, isError }) => {
		const call = !parentToolCallId && callById.get(toolCallId);
		if (!call) return;
		call.final = { result, error: isError };
		call.latestLine = undefined;
		running.delete(toolCallId);
		if (!running.size) stopTimer();
	});

	const memberOpen = (member: Member, expanded: boolean, outputGeneration: number) => {
		const state = member.type === "thinking" ? view.thinking : { open: expanded, generation: outputGeneration };
		return member.click?.generation === state.generation ? member.click.open : state.open;
	};
	const showTree = (group: Group, expanded: boolean, outputGeneration: number) =>
		group.click?.generation === view.fold.generation && group.click.outputGeneration === outputGeneration
			? group.click.open : !view.fold.closed || expanded;

	const readRow = (call: Call, open: boolean, width: number) => {
		const state = rows.get(call.id);
		if (!state) return undefined;
		const { row } = state;
		// A click changes this member only. Keep Pi's global expansion flag intact.
		const expanded = row.expanded;
		row.expanded = open;
		try {
			if (state.expanded !== open || row.argsPending) row.updateDisplay();
			// Todo's result component shows only a status glyph. Keep the full task result.
			const result = call.name === "todo" ? undefined : row.resultRendererComponent;
			const output = open ? (result ?? row.createResultFallback())?.render(width) : undefined;
			return {
				heading: (row.callRendererComponent ?? row.createCallFallback()).render(width),
				result: output,
				images: row.imageComponents.flatMap((image) => image.render(width)),
			};
		} finally {
			row.expanded = expanded;
		}
	};

	const renderTree = (group: Group, theme: Theme, width: number, expanded: boolean, outputGeneration: number) => {
		const lines = ["", truncateToWidth(groupTitle(group, theme, true), width)];
		const inner = Math.max(1, width - 6);
		const ranges: NonNullable<Group["ranges"]> = [];
		for (const [index, m] of group.members.entries()) {
			const start = lines.length;
			const last = index === group.members.length - 1;
			const body: string[] = [];
			const heading: string[] = [];
			let images: readonly string[] = [];
			let mark = "  ";
			const open = memberOpen(m, expanded, outputGeneration);
			if (m.type === "thinking") {
				if (open) {
					const text = m.text.split("\n");
					body.push(...wrapTextWithAnsi(theme.fg("thinkingText", text.slice(0, 60).join("\n")), inner));
					if (text.length > 60) body.push(theme.fg("dim", `... ${text.length - 60} more lines`));
				} else body.push(theme.italic(theme.fg("thinkingText", "Thinking…")));
			} else if (m.type === "notice") {
				mark = theme.fg("accent", `${DOT} `);
				heading.push(truncateToWidth(theme.fg("toolTitle", m.label), inner));
				if (open && m.text) body.push(...wrapTextWithAnsi(theme.fg("toolOutput", m.text), inner));
			} else {
				const file = isFileTool(m.name) ? m.name : undefined;
				const error = m.final?.error ?? false;
				const bash = m.name === "bash";
				const source = sourceLines(m, theme);
				// Pi's fallback Bash heading already has a dollar sign.
				const symbol = bash ? source ? "$ " : "" : file ? "± " : `${DOT} `;
				mark = theme.fg(error ? "error" : !m.final ? m.started ? "accent" : "dim" : file ? "mdLink" : "success", symbol);
				const native = readRow(m, open, inner);
				if (source && m.name === "codemode") heading.push(native?.heading[0] ?? theme.fg("toolTitle", m.name));
				for (const line of source ?? native?.heading ?? []) {
					if (isBlank(line)) {
						if (!heading.length) continue;
						// Pi puts file previews after the heading. The tree shows its own diff.
						if (file) break;
					}
					if (source) heading.push(...wrapTextWithAnsi(line, inner));
					else heading.push(line);
					if (!open && heading.length > COLLAPSED_CALL_LINES) break;
				}
				if (!heading.length) heading.push(theme.fg("toolTitle", m.name));
				if (m.latestLine && !open) body.push(...wrapTextWithAnsi(theme.fg("dim", m.latestLine), inner));
				if (file && m.final && !error) {
					const diff = (m.diff ??= fileDiff(file, m.final.result.details, m.args.content));
					body.push(theme.fg("dim", diff.stats));
					if (open) {
						if (m.diffView?.colors !== theme.colors) {
							m.diffView = { colors: theme.colors, component: new DiffView(diff.lines, theme, String(m.args.path ?? "")) };
						}
						body.push(...m.diffView.component.render(inner));
					}
				} else {
					const result = native?.result;
					const first = result?.findIndex((line) => !isBlank(line)) ?? -1;
					if (result && first >= 0) {
						for (let i = first; i < result.length; i++) body.push(result[i]);
					} else if (m.final && error && (file || m.name === "read")) {
						const message = resultText(m.final.result).trim().split("\n")[0] || "Tool failed";
						body.push(...wrapTextWithAnsi(theme.fg("error", message), inner));
					}
				}
				images = native?.images ?? [];
				if (!open && heading.length + body.length + images.length > COLLAPSED_CALL_LINES) {
					if (images.length) {
						images = [];
						body.push(theme.fg("dim", "… (click to view image)"));
					}
					if (heading.length + body.length > COLLAPSED_CALL_LINES) {
						body.length = Math.min(body.length, COLLAPSED_CALL_LINES - 2);
						heading.length = COLLAPSED_CALL_LINES - body.length - 1;
						heading.push(theme.fg("dim", "… (click to expand)"));
					}
				}
			}
			for (const [i, line] of heading.concat(body).entries()) {
				const branch = i === 0 ? (last ? "└ " : "├ ") : last ? "  " : "│ ";
				lines.push(truncateToWidth(`  ${theme.fg("dim", branch)}${i === 0 ? mark : "  "}${i < heading.length ? withoutBackground(line) : line}`, width));
			}
			// Image protocol lines must pass through unmodified, including their reserved blank rows.
			lines.push(...images);
			ranges.push({ start, end: lines.length, member: m });
		}
		group.ranges = ranges;
		return lines;
	};

	const renderGroup = (group: Group, id: string, theme: Theme, width: number) => {
		if (group.firstId !== id) return [];
		const expanded = view.ctx!.ui.getToolsExpanded();
		const outputGeneration = view.output.generation;
		// The group owns its image lines; don't emit Pi's separate image rows as well.
		if (showTree(group, expanded, outputGeneration)) return renderTree(group, theme, width, expanded, outputGeneration);
		group.ranges = undefined;
		return ["", ...wrapTextWithAnsi(groupTitle(group, theme, false), width)];
	};
	const proto = ToolExecutionComponent.prototype;
	const nativeRender = proto.render;
	const nativeMouse = proto.handleMouse;
	const updateDisplay = hostRow(proto).updateDisplay;
	view.patch(proto, "updateDisplay", function (this: HostRow) {
		updateDisplay.call(this);
		const state = rows.get(this.toolCallId);
		if (state?.row === this) state.expanded = this.expanded;
		else rows.set(this.toolCallId, { row: this, expanded: this.expanded });
	});
	const clickGroup = (group: Group, id: string, event: Parameters<typeof nativeMouse>[0]) => {
		if (group.firstId !== id || event.type !== "click" || event.button !== "left" || event.y <= 0) return;
		const expanded = view.ctx!.ui.getToolsExpanded();
		const outputGeneration = view.output.generation;
		const m = group.ranges?.find(({ start, end }) => event.y >= start && event.y < end)?.member;
		if (m) {
			m.click = { open: !memberOpen(m, expanded, outputGeneration), generation: m.type === "thinking" ? view.thinking.generation : outputGeneration };
		} else group.click = { open: !showTree(group, expanded, outputGeneration), generation: view.fold.generation, outputGeneration };
		view.redraw();
		return { handled: true };
	};

	view.patch(proto, "render", function (this: ToolExecutionComponent, width: number) {
		const row = hostRow(this);
		const group = groupById.get(row.toolCallId);
		const theme = view.ctx?.ui.theme;
		return group && theme ? renderGroup(group, row.toolCallId, theme, width) : nativeRender.call(this, width);
	});
	view.patch(proto, "handleMouse", function (this: ToolExecutionComponent, event: Parameters<typeof nativeMouse>[0]) {
		const id = hostRow(this).toolCallId;
		const group = groupById.get(id);
		return group && view.ctx ? clickGroup(group, id, event) : nativeMouse.call(this, event);
	});

	type CustomRow = { messageId?: string; message: { customType: string; content: NoticeContent; details?: unknown; timestamp: number } };
	const custom = CustomMessageComponent.prototype;
	const renderCustom = custom.render;
	const clickCustom = custom.handleMouse;
	const rebuildCustom = (custom as unknown as { rebuild(): void }).rebuild;
	const noticeId = (row: CustomRow) => `notice:${row.messageId ?? `${row.message.customType}:${row.message.timestamp}`}`;
	view.patch(custom, "rebuild", function (this: CustomMessageComponent) {
		const row = this as unknown as CustomRow;
		const { customType, content, details } = row.message;
		if (view.ctx && isSubagent(customType)) liveNotice(noticeId(row), customType, content, details);
		return rebuildCustom.call(this);
	});
	view.patch(custom, "render", function (this: CustomMessageComponent, width: number) {
		const theme = view.ctx?.ui.theme;
		const id = noticeId(this as unknown as CustomRow);
		const group = groupById.get(id);
		return group && theme ? renderGroup(group, id, theme, width) : renderCustom.call(this, width);
	});
	view.patch(custom, "handleMouse", function (this: CustomMessageComponent, event: Parameters<typeof nativeMouse>[0]) {
		const id = noticeId(this as unknown as CustomRow);
		const group = groupById.get(id);
		return group && view.ctx ? clickGroup(group, id, event) : clickCustom.call(this, event);
	});

	// Pi can restore entries before session_start and selects the first registered renderer.
	const runner = ExtensionRunner.prototype;
	const getEntryRenderer = runner.getEntryRenderer;
	const renderReply: NonNullable<ReturnType<typeof getEntryRenderer>> = (entry, _options, theme) => {
		const id = `notice:${entry.id}`;
		if (view.ctx) liveNotice(id, REPLY_ENTRY, String(asArgs(entry.data).message ?? ""), entry.data);
		return new MouseRegion({
			invalidate() {},
			render(width) {
				const group = groupById.get(id);
				return group && view.ctx ? renderGroup(group, id, theme, width) : [];
			},
		}, (event) => {
			const group = groupById.get(id);
			if (group && view.ctx) return clickGroup(group, id, event);
		});
	};
	view.patch(runner, "getEntryRenderer", function (this: ExtensionRunner, customType: string) {
		return customType === REPLY_ENTRY ? renderReply : getEntryRenderer.call(this, customType);
	});
}
