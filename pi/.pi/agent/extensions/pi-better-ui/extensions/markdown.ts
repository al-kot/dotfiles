import { readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getCapabilities, Image, Markdown, stripTerminalSequences } from "@earendil-works/pi-tui";
import { renderTable } from "./markdown-table.ts";
import type { View } from "./view.ts";

type ImageData = { base64: string; mimeType: string };
type Range = { start: number; end: number; key: string };
type RenderState = {
	signature?: string;
	lines: string[];
	ranges: Range[];
	overrides: Map<string, boolean>;
	generation: number;
	theme?: unknown;
};
type MediaPass = {
	state: RenderState;
	expanded: boolean;
	imageOrder: { key: string; height: number }[];
	imageSources: Map<number, string>;
	imageIndex: number;
};
const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const isImageLine = (line: string) => line.includes("\x1b_G") || line.includes("\x1b]1337;File=");

/** Whether the markdown has an inline image outside code fences */
function hasMarkdownImage(text: string): boolean {
	let inFence = false;
	for (const line of text.split("\n")) {
		if (/^\s*(```|~~~)/.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (!inFence && /!\[[^\]]*\]\([^)]+\)/.test(line)) return true;
	}
	return false;
}

type MermaidBlock = { start: number; end: number; source: string };

/** Top-level ```mermaid code blocks of a Markdown message, by line */
function mermaidBlocks(text: string): MermaidBlock[] {
	const lines = text.split("\n");
	const blocks: MermaidBlock[] = [];
	let inFence = false;
	for (let i = 0; i < lines.length; i++) {
		const fence = /^\s*```(.*)$/.exec(lines[i]);
		if (!fence) continue;
		if (inFence) {
			inFence = false;
			continue;
		}
		if (!/^mermaid\s*$/i.test(fence[1].trim())) {
			inFence = true;
			continue;
		}
		let j = i + 1;
		while (j < lines.length && !/^\s*```\s*$/.test(lines[j])) j++;
		blocks.push({ start: i, end: j, source: lines.slice(i + 1, j).join("\n") });
		i = j;
	}
	return blocks;
}

export default function installMarkdown(pi: ExtensionAPI, view: View) {
	const proto = Markdown.prototype as any;
	const nativeRender = proto.render;
	const nativeInvalidate = proto.invalidate;
	const nativeToken = proto.renderToken;
	const nativeTable = proto.renderTable;
	const states = new WeakMap<object, RenderState>();
	const passes = new WeakMap<object, MediaPass>();
	const files = new Map<string, ImageData & { mtime: number }>();
	const images = new Map<string, Image>();

	function loadImage(source: string): ImageData | undefined {
		const raw = source.trim().replace(/^<(.*)>$/, "$1");
		const data = /^data:(image\/[\w.+-]+);base64,(.+)$/i.exec(raw);
		if (data) return { mimeType: data[1].toLowerCase(), base64: data[2] };
		if (/^[a-z][\w+.-]*:/i.test(raw) && !raw.startsWith("file://")) return;
		try {
			const path = raw.startsWith("file://") ? fileURLToPath(raw) : isAbsolute(raw) ? decodeURIComponent(raw) : resolve(view.ctx!.cwd, decodeURIComponent(raw));
			const mimeType = IMAGE_TYPES[extname(path).slice(1).toLowerCase()];
			if (!mimeType) return;
			const mtime = statSync(path).mtimeMs;
			const cached = files.get(path);
			if (cached?.mtime === mtime) return cached;
			const entry = { mtime, mimeType, base64: readFileSync(path).toString("base64") };
			if (files.size >= 64) files.clear();
			files.set(path, entry);
			return entry;
		} catch {
			return;
		}
	}

	function imageLines(source: string, width: number): readonly string[] | undefined {
		const terminal = pi.getSettings().terminal;
		if (terminal?.showImages === false || !getCapabilities().images) return;
		const data = loadImage(source);
		if (!data) return;
		const maxWidthCells = Math.max(1, terminal?.imageWidthCells ?? 60);
		const key = `${data.mimeType}:${maxWidthCells}:${data.base64}`;
		let image = images.get(key);
		if (!image) {
			image = new Image(data.base64, data.mimeType, { fallbackColor: (text) => view.ctx!.ui.theme.fg("muted", text) }, { maxWidthCells });
			if (images.size >= 64) images.clear();
			images.set(key, image);
		}
		return image.render(width);
	}

	const isOpen = (pass: MediaPass, key: string) => pass.state.overrides.get(key) ?? pass.expanded;

	view.patch(proto, "render", function (this: any, width: number): string[] {
		const text = this.text;
		const ctx = view.ctx;
		const contentWidth = Math.max(1, width - this.paddingX * 2);
		if (!ctx || typeof text !== "string" || contentWidth < 24) {
			states.delete(this);
			return nativeRender.call(this, width);
		}
		const transform = this.options?.transform;
		const diagrams = typeof transform === "function" && /```\s*mermaid/i.test(text) ? mermaidBlocks(text) : [];
		const hasImages = hasMarkdownImage(text);
		if (!diagrams.length && !hasImages) {
			states.delete(this);
			return nativeRender.call(this, width);
		}
		const generation = view.output.generation;
		const expanded = ctx.ui.getToolsExpanded();
		let state = states.get(this);
		if (!state || state.generation !== generation) {
			state = { generation, overrides: new Map(), lines: [], ranges: [] };
			states.set(this, state);
		}
		const terminal = hasImages ? pi.getSettings().terminal : undefined;
		const signature = `${text}\0${width}\0${this.paddingX}\0${this.paddingY}\0${terminal?.showImages}\0${terminal?.imageWidthCells}`;
		const theme = ctx.ui.theme;
		if (state.signature === signature && state.theme === theme) return state.lines;
		const pass: MediaPass = { state, expanded, imageOrder: [], imageSources: new Map(), imageIndex: 0 };
		passes.set(this, pass);

		const options = this.options;
		if (diagrams.length) {
			const lines = text.split("\n");
			const parts: string[] = [];
			let after = 0;
			diagrams.forEach((diagram, index) => {
				parts.push(...lines.slice(after, diagram.start));
				const source = `\`\`\`mermaid\n${diagram.source}\n\`\`\``;
				const open = isOpen(pass, `diagram:${index}`);
				let display = source;
				if (!open) {
					try {
						display = transform(source, contentWidth).trimEnd() || source;
					} catch {}
				}
				parts.push("", `PBTDIAGRAMSTART${index}END`, "", display, "", `PBTDIAGRAMEND${index}END`, "");
				after = diagram.end + 1;
			});
			parts.push(...lines.slice(after));
			this.options = { ...options, transform: () => parts.join("\n") };
		}

		nativeInvalidate.call(this);
		let rendered: string[];
		try {
			rendered = nativeRender.call(this, width);
		} finally {
			this.options = options;
			passes.delete(this);
		}

		const lines: string[] = [];
		const ranges: Range[] = [];
		const add = (key: string, rows: string[]) => {
			const start = lines.length;
			lines.push(...rows);
			ranges.push({ start, end: lines.length, key });
		};
		let imageIndex = 0;
		for (let i = 0; i < rendered.length; i++) {
			const line = rendered[i];
			const diagram = /PBTDIAGRAMSTART(\d+)END/.exec(line);
			if (diagram) {
				const index = Number(diagram[1]);
				let end = i + 1;
				while (end < rendered.length && !rendered[end].includes(`PBTDIAGRAMEND${index}END`)) end++;
				if (end < rendered.length) {
					let first = i + 1;
					let last = end;
					while (first < last && !stripTerminalSequences(rendered[first]).trim()) first++;
					while (last > first && !stripTerminalSequences(rendered[last - 1]).trim()) last--;
					add(`diagram:${index}`, rendered.slice(first, last));
					i = end;
					continue;
				}
			}
			const imageSource = /PBTIMAGEOPEN(\d+)END/.exec(line);
			if (imageSource) {
				const index = Number(imageSource[1]);
				const raw = pass.imageSources.get(index);
				if (raw !== undefined) {
					const indent = this.theme.codeBlockIndent ?? "  ";
					add(`image:${index}`, raw.split("\n").map((row) => indent + this.theme.codeBlock(row)));
					continue;
				}
			}
			if (isImageLine(line)) {
				const image = pass.imageOrder[imageIndex++];
				if (image) {
					add(image.key, rendered.slice(i, i + image.height));
					i += image.height - 1;
					continue;
				}
			}
			lines.push(line);
		}
		Object.assign(state, { signature, theme, lines, ranges });
		return lines;
	});

	view.patch(proto, "invalidate", function (this: any) {
		const state = states.get(this);
		if (state) state.signature = undefined;
		return nativeInvalidate.call(this);
	});

	view.patch(proto, "handleMouse", function (this: any, event: any) {
		if (event.type !== "click" || event.button !== "left") return;
		const state = states.get(this);
		const hit = state?.ranges.find((range) => event.y >= range.start && event.y < range.end);
		if (!state || !hit || state.generation !== view.output.generation) return;
		state.overrides.set(hit.key, !(state.overrides.get(hit.key) ?? view.ctx!.ui.getToolsExpanded()));
		this.invalidate();
		view.redraw();
		return { handled: true };
	});

	view.patch(proto, "renderTable", function (this: any, token: any, width: number, next: string | undefined, style: any) {
		const theme = view.ctx?.ui.theme;
		const lines = theme && renderTable(this, theme, token, width, style);
		if (!lines) return nativeTable.call(this, token, width, next, style);
		return next && next !== "space" ? [...lines, ""] : lines;
	});

	view.patch(proto, "renderToken", function (this: any, token: any, width: number, next: string | undefined, style: any) {
		const after = next && next !== "space" ? [""] : [];
		const pass = passes.get(this);
		if (pass && token.type === "paragraph" && token.tokens.some((part: any) => part.type === "image")) {
			const lines: string[] = [];
			let chunk: any[] = [];
			const flush = (nextType: string | undefined) => {
				if (chunk.some((part) => part.type !== "text" || part.text?.trim())) {
					lines.push(...nativeToken.call(this, { ...token, tokens: chunk }, width, nextType, style));
				}
				chunk = [];
			};
			let drew = false;
			for (const part of token.tokens) {
				if (part.type !== "image") {
					chunk.push(part);
					continue;
				}
				const index = pass.imageIndex++;
				const key = `image:${index}`;
				if (isOpen(pass, key)) {
					flush("space");
					pass.imageSources.set(index, part.raw ?? `![${part.text ?? ""}](${part.href ?? ""})`);
					lines.push(`PBTIMAGEOPEN${index}END`);
					drew = true;
				} else {
					const image = imageLines(part.href, width);
					if (image?.length) {
						flush("space");
						pass.imageOrder.push({ key, height: image.length });
						lines.push(...image);
						drew = true;
					} else {
						chunk.push({ type: "text", text: part.text ?? "" });
					}
				}
			}
			if (drew) {
				flush("space");
				return next === "list" ? lines : [...lines, ...after];
			}
		}
		if (token.type === "heading" && token.depth >= 3) {
			const bold = (text: string) => this.theme.bold(text);
			return [this.renderInlineTokens(token.tokens ?? [], { applyText: bold, stylePrefix: this.getStylePrefix(bold) }), ...after];
		}
		if (token.type === "code") {
			const indent = this.theme.codeBlockIndent ?? "  ";
			const code: string[] = this.theme.highlightCode ? this.theme.highlightCode(token.text, token.lang) : token.text.split("\n").map(this.theme.codeBlock);
			return [...code.map((line) => indent + line), ...after];
		}
		return nativeToken.call(this, token, width, next, style);
	});
}
