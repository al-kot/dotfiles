import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import installFooter from "./footer.ts";
import installMarkdown from "./markdown.ts";
import installMessages from "./messages.ts";
import trackRun from "./run.ts";
import installTools from "./tools.ts";
import { createView } from "./view.ts";

export default function (pi: ExtensionAPI) {
	const view = createView(pi);
	const caption = trackRun(pi, view);
	installMarkdown(pi, view);
	installMessages(pi, view, caption);
	installTools(pi, view);
	installFooter(pi, view);
}
