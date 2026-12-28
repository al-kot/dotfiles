import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, type TUI } from "@earendil-works/pi-tui";

export type View = ReturnType<typeof createView>;

export function thinkingKey(message: { timestamp: number }, partIndex: number): string {
	return `${message.timestamp}:${partIndex}`;
}

export function createView(pi: ExtensionAPI) {
	let ctx: ExtensionContext | undefined;
	let tui: TUI | undefined;
	let stopInput: (() => void) | undefined;
	let expanded = false;
	let generation = 0;
	const restore: (() => void)[] = [];
	const thinking = { open: false, generation: 0, hosted: new Set<string>() };
	const fold = { closed: false, generation: 0 };

	const redraw = (force = true) => tui?.requestRender(force);

	pi.on("session_start", (_event, current) => {
		if (!current.hasUI) return;
		ctx = current;
		expanded = current.ui.getToolsExpanded();
		stopInput = current.ui.onTerminalInput((data) => {
			if (isKeyRelease(data)) return;
			if (matchesKey(data, "ctrl+t")) {
				thinking.open = !thinking.open;
				thinking.generation++;
			} else if (matchesKey(data, "alt+o")) {
				fold.closed = !fold.closed;
				fold.generation++;
			} else {
				return;
			}
			redraw();
			return { consume: true };
		});
	});
	pi.on("session_shutdown", () => {
		stopInput?.();
		stopInput = undefined;
		for (const undo of restore.reverse()) undo();
		restore.length = 0;
		tui = ctx = undefined;
	});

	return {
		get ctx() { return ctx; },
		thinking,
		fold,
		output: {
			get generation() {
				const current = ctx?.ui.getToolsExpanded() ?? false;
				if (expanded !== current) {
					expanded = current;
					generation++;
				}
				return generation;
			},
		},
		attach(current: TUI) { tui = current; },
		redraw,
		patch(target: object, key: string, value: unknown) {
			const previous = Object.getOwnPropertyDescriptor(target, key);
			Object.defineProperty(target, key, { value, writable: true, configurable: true });
			restore.push(() => {
				if (previous) Object.defineProperty(target, key, previous);
				else Reflect.deleteProperty(target, key);
			});
		},
	};
}
