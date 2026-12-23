import { render } from "preact";
import { App } from "@modelcontextprotocol/ext-apps";
import { Root } from "./root.js";
import { isDark } from "./theme.js";
import "./tokens.css";

// The card has no tools of its own, for the host's model or for the browser's.
const app = new App({ name: "FibX", version: "1.0.0" }, {}, { webMcpBridge: false });

/**
 * `:root.dark` from the host context's theme, else from the OS. Run now, as a
 * guess before the host has answered; again once `connect` has the host's
 * initial context; and on every context change, after which getHostContext
 * already holds the merged context, so a change that leaves the theme out
 * keeps the last one.
 */
function applyTheme(): void {
	const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
	document.documentElement.classList.toggle(
		"dark",
		isDark(app.getHostContext()?.theme, prefersDark)
	);
}
applyTheme();
app.addEventListener("hostcontextchanged", applyTheme);

render(
	<Root app={app} connect={() => app.connect().then(applyTheme)} />,
	document.getElementById("root")!
);
