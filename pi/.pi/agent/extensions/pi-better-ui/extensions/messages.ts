import { AssistantMessageComponent, CustomEditor, UserMessageComponent, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Markdown, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { thinkingKey, type View } from "./view.ts";

const PROMPT_START = "\x1b]133;A\x07";
const PROMPT_END = "\x1b]133;B\x07\x1b]133;C\x07";

export default function installMessages(pi: ExtensionAPI, view: View, caption: (timestamp: number) => string | undefined) {
	const assistants = new WeakMap<object, { height: number; open?: boolean; generation: number }>();
	const prompts = new WeakMap<object, { text: string; theme: Theme; source: Markdown; body: Markdown }>();
	const assistant = AssistantMessageComponent.prototype as any;
	const user = UserMessageComponent.prototype as any;
	const renderAssistant = assistant.render;
	const handleAssistantMouse = assistant.handleMouse;
	const buildContent = assistant.buildContent;
	const renderUser = user.render;
	const handleUserMouse = user.handleMouse;

	view.patch(assistant, "buildContent", function (this: any, ...args: unknown[]) {
		if (!view.ctx) return buildContent.apply(this, args);
		const hide = this.hideThinkingBlock;
		this.hideThinkingBlock = true;
		try {
			return buildContent.apply(this, args);
		} finally {
			this.hideThinkingBlock = hide;
		}
	});

	view.patch(assistant, "render", function (this: any, width: number) {
		const lines: string[] = renderAssistant.call(this, width);
		const theme = view.ctx?.ui.theme;
		const message: AssistantMessage | undefined = this.lastMessage;
		if (!theme || !message) return lines;
		const runs = message.content.flatMap((part, index) =>
			part.type === "thinking" && part.thinking.trim() && !view.thinking.hosted.has(thinkingKey(message, index)) ? [part.thinking.trim()] : []);
		const thinking = view.thinking;
		let state = assistants.get(this);
		if (!state || state.generation !== thinking.generation) {
			state = { height: 0, generation: thinking.generation };
			assistants.set(this, state);
		}
		const rows: string[] = [];
		if (runs.length && (state.open ?? thinking.open)) {
			const trace = runs.join("\n\n").split("\n");
			for (const line of trace.slice(0, 60)) rows.push(...wrapTextWithAnsi(theme.fg("thinkingText", line), Math.max(1, width - 2)));
			if (trace.length > 60) rows.push(theme.fg("dim", `... ${trace.length - 60} more lines`));
		} else if (runs.length) {
			rows.push(theme.italic(theme.fg("thinkingText", "Thinking…")));
		}
		state.height = rows.length;
		const time = caption(message.timestamp);
		if (!rows.length && !time) return lines;
		return [...rows.map((line) => `  ${line}`), ...lines, ...(time ? [theme.fg("muted", `◷ ${time}`)] : [])];
	});

	view.patch(assistant, "handleMouse", function (this: any, event: any) {
		const state = assistants.get(this);
		if (!state?.height) return handleAssistantMouse.call(this, event);
		if (event.type === "click" && event.button === "left" && event.y >= 0 && event.y < state.height) {
			state.open = !(state.open ?? view.thinking.open);
			view.redraw();
			return { handled: true };
		}
		return handleAssistantMouse.call(this, { ...event, y: event.y - state.height });
	});

	view.patch(user, "render", function (this: any, width: number) {
		const theme = view.ctx?.ui.theme;
		const source = this.children?.[0];
		if (!theme || !(source instanceof Markdown) || width < 3) return renderUser.call(this, width);
		const markdown = source as any;
		let prompt = prompts.get(this);
		if (!prompt || prompt.source !== source || prompt.text !== markdown.text || prompt.theme !== theme) {
			const { bgColor, ...style } = markdown.defaultTextStyle ?? {};
			prompt = { text: markdown.text, theme, source, body: new Markdown(markdown.text, 0, 0, markdown.theme, style, markdown.options) };
			prompts.set(this, prompt);
		}
		const rail = theme.fg("accent", "▎") + " ";
		const rule = theme.fg("borderMuted", "─".repeat(width));
		const body = prompt.body.render(width - 2).map((line) => truncateToWidth(rail + line, width, ""));
		return [PROMPT_START + rule, rail, ...body, rail, rule + PROMPT_END];
	});

	view.patch(user, "handleMouse", function (this: any, event: any) {
		const body = prompts.get(this)?.body as any;
		const handled = body?.handleMouse?.({ ...event, x: event.x - 2, y: event.y - 2 });
		return handled ?? handleUserMouse?.call(this, event);
	});

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		ctx.ui.setHiddenThinkingLabel("");
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			const editor = new CustomEditor(tui, theme, keybindings, { embedWorkingStatus: true });
			Object.defineProperty(editor, "borderColor", { get: () => (text: string) => ctx.ui.theme.fg("accent", text), set: () => {} });
			return editor;
		});
	});
}
