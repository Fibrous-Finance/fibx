// What is inside the published file, and may it ship? Runs at the end of every
// build, on the module lists the two bundlers report.
//
// FibX has no runtime dependencies because it carries them, which moves three
// duties from npm to this repo:
//
// - their licences: most ask for the notice to travel with the code, and
//   WalletConnect's asks for a full copy. Written to
//   dist/THIRD_PARTY_LICENSES.txt, which package.json publishes.
// - their Node floors: npm warns about an `engines` it can see, and it cannot
//   see these. package.json's own floor must sit inside all of them.
// - their weight: `npx fibx` downloads all of it.

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import semver from "semver";

/** Ceilings, not targets. Raising one is a decision to make in review. */
const BUDGETS = {
	"dist/index.js": 2_100_000,
	// Bytes, not characters: the two differ by ~18 KB on this document.
	"ui/dist/index.html": 335_000,
};

/** Licences this project may redistribute, with a notice. Anything new is read first. */
const LICENSES = new Set([
	"MIT",
	"ISC",
	"0BSD",
	"BSD-2-Clause",
	"BSD-3-Clause",
	"Apache-2.0",
	"(Apache-2.0 AND MIT)",
]);

/** Not an SPDX licence: read in full, terms recorded in README.md under "License". */
const READ_BY_HAND = new Set([
	"@walletconnect/core",
	"@walletconnect/sign-client",
	"@walletconnect/types",
	"@walletconnect/utils",
]);

const readJson = (path) => JSON.parse(readFileSync(path, "utf-8"));
const problems = [];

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

const packages = new Map();
for (const file of bundledFiles()) {
	if (!file.includes("node_modules")) continue;
	const pkg = owner(file.replace(/^\0/, "").split("?")[0]);
	if (pkg) packages.set(`${pkg.name}@${pkg.version}`, pkg);
}
if (packages.size === 0) problems.push("no bundled package was found, so nothing was checked");

const floor = readJson("package.json").engines.node;
const sections = [];

for (const [id, pkg] of [...packages].sort(([a], [b]) => a.localeCompare(b))) {
	const license = typeof pkg.license === "string" ? pkg.license : pkg.license?.type;
	if (!LICENSES.has(license) && !READ_BY_HAND.has(pkg.name)) {
		problems.push(`${id} is licensed "${license}", which nobody here has read`);
	}

	const engines = pkg.engines?.node;
	if (engines && !semver.subset(floor, engines)) {
		problems.push(`${id} needs Node ${engines}, but package.json promises ${floor}`);
	}

	const texts = readdirSync(pkg.dir)
		.filter((name) => /^(licen[cs]e|copying|notice)/i.test(name))
		.map((name) => readFileSync(join(pkg.dir, name), "utf-8").trim());
	const author = typeof pkg.author === "string" ? pkg.author : pkg.author?.name;
	const body =
		texts.length > 0
			? texts.join("\n\n")
			: `Licensed ${license}${author ? `, by ${author}` : ""}. The package ships no licence file.`;
	sections.push(`${"=".repeat(80)}\n${id} (${license})\n${"=".repeat(80)}\n\n${body}\n`);
}

writeFileSync(
	"dist/THIRD_PARTY_LICENSES.txt",
	"dist/index.js bundles the packages below. Their licences and notices follow.\n\n" +
		"Portions © 2025 Reown, Inc. All Rights Reserved.\n\n" +
		sections.join("\n")
);

for (const [path, limit] of Object.entries(BUDGETS)) {
	const { size } = statSync(path);
	if (size > limit) problems.push(`${path} is ${size} bytes, over its ${limit}-byte budget`);
	console.log(`bundle: ${path} ${size} bytes (budget ${limit})`);
}
console.log(`bundle: ${packages.size} packages, licences in dist/THIRD_PARTY_LICENSES.txt`);

if (problems.length > 0) {
	for (const problem of problems) console.error(`bundle: ${problem}`);
	process.exit(1);
}
