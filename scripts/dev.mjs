// `pnpm dev` loads this before src/index.ts. The MCP server imports the app's
// document as text, which tsup's `loader` does in a build and tsx cannot.

import { register } from "node:module";

const htmlAsText = `
	import { readFile } from "node:fs/promises";
	export async function load(url, context, next) {
		if (!url.endsWith(".html")) return next(url, context);
		const text = await readFile(new URL(url), "utf-8");
		return {
			format: "module",
			shortCircuit: true,
			source: "export default " + JSON.stringify(text),
		};
	}`;
register(`data:text/javascript,${encodeURIComponent(htmlAsText)}`);
