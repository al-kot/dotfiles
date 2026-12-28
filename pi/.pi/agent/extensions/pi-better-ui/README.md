# pi-better-tui

Some ui tweaks to pi agent's tui.

![demo](media/demo.png)

## Install

```sh
pi install git:github.com/al-kot/pi-better-tui
```
## Changes

- User prompts have a frame. The editor border uses the same accent color.
- Terminal Markdown has formatted tables and Mermaid diagrams. Supported terminals can display local and embedded images.
- Tool trees group consecutive top-level tool calls by default. Interactive tools still open their own controls.
- Each tool preview uses up to five lines. Expand a row to see the rest of the command or script.
- Shiki highlights Bash commands, Python code in `python -c`, and Codemode scripts.
- Tool rows use Pi's headings and result formatting. File changes keep the tree's diffs. Expanded todo rows show the full result.
- Subagent calls, visible notices, and supervisor replies use the same tree view.
- Thinking appears in tool trees or in a separate row when no tree contains it.
- The working line shows elapsed time and a rolling output speed. The reply caption shows turn tokens and average speed.
- The footer shows the model and branch. It also shows context use, session tokens, and cost.
- On native `openai-codex` models, the footer polls the Codex usage endpoint with Pi's existing login.
  Each quota value shows the time until reset and the percentage remaining.

## Configuration

None.

## Controls

| Key or action | Effect |
| --- | --- |
| `Ctrl+O` | Toggle tool output and Markdown source views. |
| `Alt+O` | Toggle tool trees between branches and one summary line. |
| `Ctrl+T` | Toggle thinking text. |
| Click a tree header | Toggle that tree. |
| Click a tool or thinking row | Toggle that row. |
| Click a diagram or inline image | Switch between the rendered view and its source. |

## Credits

- [pi-polish](https://github.com/PrTang314/pi-extensions) and
  [pi-context-bar](https://github.com/PrTang314/pi-extensions) by Thomas van Dongen
- [pi-zentui](https://github.com/pio-luca/pi-zentui) for the framed user messages and the working line design
