import { getLanguageFromPath, highlightCode, type Theme } from "@earendil-works/pi-coding-agent";
import { backgroundAnsi, foregroundAnsi, mixColors, type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { diffWordsWithSpace } from "diff";

const BG_RESET = "\x1b[49m";
const FG_RESET = "\x1b[39m";

// Diff colors come from the active pi theme: the toolDiff* foregrounds and the tool box backgrounds as line bands
function diffTones(theme: Theme) {
	const mode = theme.getColorMode();
	const colors = theme.colors;
	return {
		addedBg: theme.getBgAnsi("toolSuccessBg"),
		removedBg: theme.getBgAnsi("toolErrorBg"),
		addedWordBg: backgroundAnsi(mixColors(colors.toolSuccessBg, colors.toolDiffAdded, 0.35), mode),
		removedWordBg: backgroundAnsi(mixColors(colors.toolErrorBg, colors.toolDiffRemoved, 0.35), mode),
		addedGutter: foregroundAnsi(colors.toolDiffAdded, mode),
		removedGutter: foregroundAnsi(colors.toolDiffRemoved, mode),
	};
}

type Span = [number, number];

/**
 * The changed words of a replaced line, as column spans on each side (jsdiff word diff). Changes separated only by
 * whitespace merge into one span. Undefined when the lines share too little for word highlighting to mean anything.
 */
function changedSpans(before: string, after: string): [Span[], Span[]] | undefined {
	const removed: Span[] = [];
	const added: Span[] = [];
	let [b, a, same] = [0, 0, 0];
	const push = (spans: Span[], start: number, end: number) => {
		const last = spans[spans.length - 1];
		if (last && /^\s*$/.test((spans === removed ? before : after).slice(last[1], start))) last[1] = end;
		else spans.push([start, end]);
	};
	for (const part of diffWordsWithSpace(before, after)) {
		const n = part.value.length;
		if (part.removed) push(removed, b, (b += n));
		else if (part.added) push(added, a, (a += n));
		else {
			b += n;
			a += n;
			same += part.value.trim().length;
		}
	}
	if (same < 0.3 * Math.max(before.trim().length, after.trim().length)) return undefined;
	return [removed, added];
}

function withBackground(line: string, spans: Span[], on: string, off: string): string {
	const marked = (col: number) => spans.some(([start, end]) => col >= start && col < end);
	let out = "";
	let col = 0;
	let inside = false;
	for (let i = 0; i < line.length; ) {
		const esc = /^\x1b\[[0-9;]*m/.exec(line.slice(i));
		if (esc) {
			out += esc[0] + (inside && /^\x1b\[0?m$/.test(esc[0]) ? on : "");
			i += esc[0].length;
			continue;
		}
		const want = marked(col);
		if (want !== inside) {
			out += want ? on : off;
			inside = want;
		}
		out += line[i++];
		col++;
	}
	return inside ? out + off : out;
}

export class DiffView implements Component {
	private highlighted: string[];
	private tones: ReturnType<typeof diffTones>;
	private cachedRender?: { width: number; lines: string[] };

	constructor(
		private lines: string[],
		private theme: Theme,
		path = "",
	) {
		const tones = (this.tones = diffTones(theme));
		// Highlight each side of the diff as one snippet so multi-line strings and docstrings color correctly
		const bodies = lines.map((line) => (/^[+\- ]\s*\d*\s(.*)$/.exec(line)?.[1] ?? line.slice(1)).replace(/\t/g, "    "));
		const lang = getLanguageFromPath(path);
		const side = (skip: string) => {
			const index = lines.flatMap((line, i) => (line[0] === skip ? [] : [i]));
			const code = index.map((i) => bodies[i]).join("\n");
			const highlighted = lang ? highlightCode(code, lang) : [];
			return highlighted.length === index.length ? new Map(index.map((i, k) => [i, highlighted[k]])) : undefined;
		};
		const [before, after] = [side("+"), side("-")];
		this.highlighted = bodies.map((b, i) => (lines[i][0] === "-" ? before : after)?.get(i) ?? theme.fg("toolTitle", b));

		for (let i = 0; i < lines.length && lines.length <= 600; ) {
			if (lines[i][0] !== "-") {
				i++;
				continue;
			}
			let removedEnd = i;
			while (removedEnd < lines.length && lines[removedEnd][0] === "-") removedEnd++;
			let addedEnd = removedEnd;
			while (addedEnd < lines.length && lines[addedEnd][0] === "+") addedEnd++;
			for (let k = 0; k < Math.min(removedEnd - i, addedEnd - removedEnd); k++) {
				const [r, a] = [i + k, removedEnd + k];
				const spans = changedSpans(bodies[r], bodies[a]);
				if (!spans) continue;
				this.highlighted[r] = withBackground(this.highlighted[r], spans[0], tones.removedWordBg, tones.removedBg);
				this.highlighted[a] = withBackground(this.highlighted[a], spans[1], tones.addedWordBg, tones.addedBg);
			}
			i = addedEnd;
		}
	}

	render(width: number): string[] {
		if (this.cachedRender?.width === width) return this.cachedRender.lines;

		const { addedBg, removedBg, addedGutter, removedGutter } = this.tones;
		const out = this.lines.map((line, i) => {
			const sign = line[0];
			const num = /^[+\- ](\s*\d*)\s/.exec(line)?.[1] ?? "";
			const gutterText = `    ${num} ${sign === " " ? " " : sign} `;
			const gutter = sign === "+" ? addedGutter + gutterText + FG_RESET : sign === "-" ? removedGutter + gutterText + FG_RESET : this.theme.fg("toolDiffContext", gutterText);
			// Bands stop two columns short of the right edge, like Claude Code's
			const inner = Math.max(1, width - 2);
			const text = truncateToWidth(gutter + this.highlighted[i], inner);
			if (sign === " ") return text;
			const bg = sign === "+" ? addedBg : removedBg;
			const pad = " ".repeat(Math.max(0, inner - visibleWidth(text)));
			// Highlighter resets would end the band early, so restore the background after each one
			return `${bg}${text.replace(/\x1b\[0?m/g, (m) => m + bg)}${pad}${BG_RESET}`;
		});
		this.cachedRender = { width, lines: out };
		return out;
	}

	invalidate(): void {
		this.cachedRender = undefined;
	}
}

function lineCount(n: number): string {
	return `${n} line${n === 1 ? "" : "s"}`;
}

/** The size line and the diff lines of an edit or write result */
export function fileDiff(toolName: "edit" | "write", details: unknown, content: unknown): { stats: string; lines: string[] } {
	if (toolName === "edit") {
		const diff = (details as { diff?: unknown } | undefined)?.diff;
		const lines = typeof diff === "string" ? diff.split("\n").filter(Boolean) : [];
		const added = lines.filter((l) => l.startsWith("+")).length;
		const removed = lines.filter((l) => l.startsWith("-")).length;
		return { stats: `Added ${lineCount(added)}, removed ${lineCount(removed)}`, lines };
	}
	const text = typeof content === "string" ? content : "";
	const body = text ? text.replace(/\n$/, "").split("\n") : [];
	const width = String(body.length).length;
	return { stats: `Wrote ${lineCount(body.length)}`, lines: body.map((line, i) => `+${String(i + 1).padStart(width)} ${line}`) };
}
