// Do the files that name a version agree? CI runs this on every push, and the
// release workflow runs it on the tag, where the tag must agree too.
//
// npm and the MCP registry each reject some of these mismatches, but only after
// the other has published, and a published version cannot be replaced.
//
// `--notes` prints the version's changelog section, the release's body, instead
// of the summary.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({ options: { notes: { type: "boolean" } } });

const pkg = JSON.parse(readFileSync("package.json", "utf-8"));
const server = JSON.parse(readFileSync("server.json", "utf-8"));
const { version } = pkg;
const problems = [];

function mustEqual(label, actual, expected) {
	if (actual !== expected) problems.push(`${label} is "${actual}", expected "${expected}"`);
}

mustEqual("server.json version", server.version, version);
mustEqual("server.json packages[0].version", server.packages?.[0]?.version, version);
mustEqual("package.json mcpName", pkg.mcpName, server.name);
if (process.env.GITHUB_REF_TYPE === "tag") {
	mustEqual("the tag", process.env.GITHUB_REF_NAME, `v${version}`);
}

if ("dependencies" in pkg) {
	problems.push(
		"package.json has `dependencies`; everything ships bundled, so use devDependencies"
	);
}

/** The body of the version's changelog section, or null with the problem recorded. */
function changelogSection() {
	const lines = readFileSync("CHANGELOG.md", "utf-8").split(/\r?\n/);
	const start = lines.findIndex((line) => line.startsWith(`## [${version}]`));
	if (start === -1) {
		problems.push(`CHANGELOG.md has no "## [${version}]" section`);
		return null;
	}
	if (!/\] — \d{4}-\d{2}-\d{2}$/.test(lines[start])) {
		problems.push(`CHANGELOG.md heading "${lines[start]}" does not end in " — YYYY-MM-DD"`);
	}
	const rest = lines.slice(start + 1);
	const end = rest.findIndex((line) => line.startsWith("## "));
	const body = (end === -1 ? rest : rest.slice(0, end)).join("\n").trim();
	if (body === "") problems.push(`CHANGELOG.md section for ${version} is empty`);
	return body;
}
const notes = changelogSection();

if (problems.length > 0) {
	for (const problem of problems) console.error(`release: ${problem}`);
	process.exit(1);
}
console.log(args.notes ? notes : `release: ${pkg.name} ${version} is consistent`);
