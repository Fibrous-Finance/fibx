import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import documentHtml from "../../ui/dist/index.html";

// vite-plugin-singlefile inlines everything the document imports — including
// the SDK's `App` schema layer, most of its weight — into ONE self-contained
// HTML file, which esbuild then inlines as text into the server bundle every
// `fibx` invocation loads and `npx fibx` downloads. A second entry would carry
// its own copy of that layer, so there is exactly one built document and
// exactly one ui:// URI.
export const APP_URI = "ui://fibx/app.html";

/**
 * The pairing view copies the wc: URI. Declaring that is necessary and not
 * sufficient: the app still feature-detects, and falls back to
 * execCommand("copy"), because a host may refuse. No CSP domains are asked for,
 * so the host's default holds and the document can reach no server of its own.
 *
 * A border, because this card moves money: what is FibX and what is the
 * conversation around it should be plain to see.
 */
const META = { ui: { prefersBorder: true, permissions: { clipboardWrite: {} } } };

export function registerApp(server: McpServer): void {
	registerAppResource(
		server,
		"FibX",
		APP_URI,
		{
			title: "FibX",
			description:
				"Wallet, balances, signing policy and a swap form. Drawn by the host for open_fibx.",
			mimeType: RESOURCE_MIME_TYPE,
			_meta: META,
		},
		async () => ({
			// Hosts read the metadata from here first, and from the listing if
			// it is missing.
			contents: [
				{ uri: APP_URI, mimeType: RESOURCE_MIME_TYPE, text: documentHtml, _meta: META },
			],
		})
	);
}
