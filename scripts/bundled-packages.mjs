// Which npm packages are inside dist/index.js? Read from the module lists the
// two bundlers report, because npm cannot say: package.json declares them as
// devDependencies, beside tools that ship nothing. The licence check and the
// SBOM both start here, so they cannot disagree.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const readJson = (path) => JSON.parse(readFileSync(path, "utf-8"));

function bundledFiles() {
	const { outputs } = readJson("dist/metafile-esm.json");
	const server = Object.values(outputs).flatMap((output) =>
		Object.entries(output.inputs)
			.filter(([, { bytesInOutput }]) => bytesInOutput > 0)
			.map(([path]) => path)
	);
	return [...server, ...readJson("ui/dist/modules.json")];
}

/** The package a file belongs to: the nearest package.json that has a name and a version. */
function owner(file) {
	for (let dir = dirname(resolve(file)); dir !== dirname(dir); dir = dirname(dir)) {
		const manifest = join(dir, "package.json");
		if (!existsSync(manifest)) continue;
		const pkg = readJson(manifest);
		if (pkg.name && pkg.version) return { dir, ...pkg };
	}
	return null;
}

/** Every bundled package's manifest plus its `dir`, as [name@version, package], sorted. */
export function bundledPackages() {
	const packages = new Map();
	for (const file of bundledFiles()) {
		if (!file.includes("node_modules")) continue;
		const pkg = owner(file.replace(/^\0/, "").split("?")[0]);
		if (pkg) packages.set(`${pkg.name}@${pkg.version}`, pkg);
	}
	return [...packages].sort(([a], [b]) => a.localeCompare(b));
}

/** The licence a manifest declares, in either the current or the old object form. */
export const licenseOf = ({ license }) => (typeof license === "string" ? license : license?.type);
