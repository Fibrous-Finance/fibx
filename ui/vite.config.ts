import { defineConfig, type Plugin } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import { zodEnglishOnlyVite } from "../build/zod-locales.js";

/** Writes the modules that reached the bundle, for scripts/check-bundle.mjs. */
function moduleList(): Plugin {
	return {
		name: "module-list",
		generateBundle(_options, bundle) {
			const modules = Object.values(bundle).flatMap((chunk) =>
				chunk.type === "chunk"
					? Object.entries(chunk.modules)
							.filter(([, { renderedLength }]) => renderedLength > 0)
							.map(([id]) => id)
					: []
			);
			this.emitFile({
				type: "asset",
				fileName: "modules.json",
				source: JSON.stringify(modules),
			});
		},
	};
}

export default defineConfig({
	root: "ui",
	plugins: [zodEnglishOnlyVite, moduleList(), viteSingleFile()],
	oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
	build: {
		outDir: "dist",
		emptyOutDir: true,
		// One file has no chunks to preload.
		modulePreload: false,
	},
});
