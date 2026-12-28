import { type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import shell from "@shikijs/langs/shellscript";
import python from "@shikijs/langs/python";
import typescript from "@shikijs/langs/typescript";
import { createHighlighterCore, type HighlighterCore, type ThemeRegistration } from "shiki/core";
import { createOnigurumaEngine } from "shiki/engine/oniguruma";

// Shiki selects a syntax token. Pi supplies the active theme color for that token.
const scopes: [string, ThemeColor][] = [
	["comment", "syntaxComment"],
	["string.quoted, string.regexp, string.interpolated", "syntaxString"],
	["string.unquoted", "syntaxVariable"],
	["constant", "syntaxNumber"],
	["keyword, storage", "syntaxKeyword"],
	["keyword.operator", "syntaxOperator"],
	["support.function, entity.name.function, meta.statement.command, meta.function-call", "syntaxFunction"],
	["entity.name.type, support.type, support.class", "syntaxType"],
	["variable, parameter", "syntaxVariable"],
	["punctuation", "syntaxPunctuation"],
];
const colors = new Map<string, ThemeColor>();
const tokenizer = {
	name: "pi-tokens",
	type: "dark",
	colors: { "editor.foreground": "#000000" },
	tokenColors: scopes.map(([scope, color], index) => {
		const foreground = `#${String(index + 1).padStart(6, "0")}`;
		colors.set(foreground, color);
		return { scope: scope.split(", "), settings: { foreground } };
	}),
} satisfies ThemeRegistration;

const PYTHON_INLINE = /\bpython3?(?:\.\d+)?[ \t]+-c[ \t]+("(?:[^"\\]|\\[\s\S])*"|'[^']*')/g;

type Language = "shellscript" | "python" | "typescript";

function paint(shiki: HighlighterCore, theme: Theme, text: string, lang: Language, raw?: string[]): string {
	let offset = 0;
	return shiki.codeToTokensBase(text, { lang, theme: tokenizer.name }).map((line) => {
		const rendered = line.map(({ content, color }) => {
			const shown = raw ? raw.slice(offset, offset + content.length).join("") : content;
			offset += content.length;
			return theme.fg(colors.get(color?.toLowerCase() ?? "") ?? "text", shown);
		}).join("");
		offset++;
		return rendered;
	}).join("\n");
}

function paintShell(shiki: HighlighterCore, theme: Theme, text: string): string {
	let output = "";
	let end = 0;
	for (const match of text.matchAll(PYTHON_INLINE)) {
		const quoted = match[1];
		const start = match.index + match[0].length - quoted.length;
		const quote = quoted[0];
		const source = quoted.slice(1, -1);
		output += paint(shiki, theme, text.slice(end, start), "shellscript");
		output += theme.fg("syntaxString", quote);
		if (quote === '"') {
			// Parse shell escapes for coloring. Keep the original text in the tree.
			const raw = source.match(/\\["\\$`]|[\s\S]/g) ?? [];
			output += paint(shiki, theme, raw.map((part) => part.at(-1)).join(""), "python", raw);
		} else {
			output += paint(shiki, theme, source, "python");
		}
		output += theme.fg("syntaxString", quote);
		end = start + quoted.length;
	}
	return output + paint(shiki, theme, text.slice(end), "shellscript");
}

export function createSourceHighlighter(redraw: () => void) {
	let shiki: HighlighterCore | undefined;
	let stopped = false;
	void createHighlighterCore({ themes: [tokenizer], langs: [shell, python, typescript], engine: createOnigurumaEngine(import("shiki/wasm")) })
		.then((highlighter) => {
			if (stopped) highlighter.dispose();
			else {
				shiki = highlighter;
				redraw();
			}
		})
		.catch(() => {}); // Pi's renderer is the fallback.
	return {
		get ready() { return shiki !== undefined; },
		highlight(text: string, tool: "bash" | "codemode", theme: Theme): string[] | undefined {
			if (!shiki) return;
			try {
				return (tool === "bash" ? paintShell(shiki, theme, text) : paint(shiki, theme, text, "typescript")).split("\n");
			} catch {
				return undefined;
			}
		},
		dispose() {
			stopped = true;
			shiki?.dispose();
		},
	};
}
