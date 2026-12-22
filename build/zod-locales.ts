/**
 * Keeps zod's error-message translations out of both bundles.
 *
 * `import { z } from "zod"` reaches `zod/v4/locales/index.js`, which re-exports
 * every language as a namespace object, so no bundler can drop the unused ones.
 * That was 187 KB in the server bundle and the same again inside the widget it
 * carries. zod loads English from `locales/en.js` directly; the index exists
 * only for `z.locales.<lang>`, which nothing here uses.
 */
const INDEX = /[\\/]zod[\\/]v4[\\/]locales[\\/]index\.js$/;
const ENGLISH_ONLY = 'export { default as en } from "./en.js";';

/** For tsup's `esbuildPlugins`. Typed structurally: esbuild is tsup's dependency, not ours. */
export const zodEnglishOnlyEsbuild = {
	name: "zod-english-only",
	setup(build: {
		onLoad(
			options: { filter: RegExp },
			callback: () => { contents: string; loader: "js" }
		): void;
	}): void {
		build.onLoad({ filter: INDEX }, () => ({ contents: ENGLISH_ONLY, loader: "js" }));
	},
};

/** For Vite, which builds the widget. */
export const zodEnglishOnlyVite = {
	name: "zod-english-only",
	enforce: "pre" as const,
	load(id: string): string | undefined {
		return INDEX.test(id.split("?")[0] ?? id) ? ENGLISH_ONLY : undefined;
	},
};
