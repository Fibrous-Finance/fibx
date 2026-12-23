import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fibx } from "../../testing/cli.js";

/** The one the system comes with: on macOS that is 3.2, from 2007. */
const BASH = "/bin/bash";
const has = (shell: string) => spawnSync(shell, ["--version"]).status === 0;

const home = mkdtempSync(join(tmpdir(), "fibx-shell-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

function inShell(shell: string, flags: string[], script: string): string {
	return execFileSync(shell, [...flags, "-c", script], {
		encoding: "utf-8",
		env: { PATH: process.env.PATH, HOME: home, ZDOTDIR: home },
	});
}

/** The line the script tells people to put in their startup file, with a `fibx` that has it ready. */
async function install(shell: string): Promise<string> {
	const { stdout } = await fibx("completion", shell);
	const file = join(home, `fibx.${shell}`);
	writeFileSync(file, stdout);
	const [, line] = /^# {3}(.*fibx completion .*)$/m.exec(stdout) ?? [];
	return `fibx() { cat '${file}'; }\n${line}`;
}

describe.skipIf(!has(BASH))("in bash", () => {
	let loaded: string;
	beforeAll(async () => {
		loaded = await install("bash");
	});

	/** What Tab offers with the cursor at the end of the line. */
	function complete(line: string): string[] {
		const words = line.split(" ");
		const script = `${loaded}
			COMP_WORDS=(${words.map((word) => `'${word}'`).join(" ")})
			COMP_CWORD=${words.length - 1}
			"$(complete -p fibx | sed 's/.*-F \\([^ ]*\\).*/\\1/')"
			printf '%s\\n' "\${COMPREPLY[@]}"`;
		return inShell(BASH, ["--norc", "--noprofile"], script).split("\n").filter(Boolean);
	}

	it.each([
		["fibx tr", ["trade"]],
		["fibx auth ", expect.arrayContaining(["setup", "connect", "login", "import", "logout"])],
		["fibx auth lo", ["login", "logout"]],
		["fibx quote --chain ", ["base", "hyperevm", "monad"]],
		["fibx balance -c mo", ["monad"]],
		["fibx trade 1 ETH USDC --max", ["--max-price-impact"]],
		["fibx trade 1 ETH USDC --js", ["--json"]],
		// An alias takes the same flags.
		["fibx swap 1 ETH USDC --min", ["--min-received"]],
		// What an option was given is not a command.
		["fibx --chain base auth log", ["login", "logout"]],
	])("completes %j", (line, offered) => {
		expect(complete(line)).toEqual(offered);
	});

	it("does not offer a command inside another", () => {
		expect(complete("fibx auth ")).not.toContain("trade");
		expect(complete("fibx trade --")).not.toContain("--spender");
	});
});

describe.skipIf(!has("zsh"))("in zsh", () => {
	let loaded: string;
	beforeAll(async () => {
		loaded = await install("zsh");
	});

	// zsh filters by what was typed after this, so more than the match is fine.
	it.each([
		["fibx tr", "trade"],
		["fibx auth ", "connect"],
		["fibx quote --chain ", "monad"],
	])("offers what completes %j", (line, wanted) => {
		const words = line.split(" ");
		const script = `${loaded}
			words=(${words.map((word) => `'${word}'`).join(" ")})
			CURRENT=\${#words}
			COMP_WORDS=("\${words[@]}")
			COMP_CWORD=$((CURRENT - 1))
			print -r -- "registered as \${_comps[fibx]}"
			compgen -F _fibx -- "\${words[-1]}"`;

		const [registered, ...offered] = inShell("zsh", ["-f"], script).split("\n");

		expect(registered).toContain("_fibx");
		expect(offered).toContain(wanted);
	});

	// compinit starts the table over: whatever was defined after the first one,
	// kubectl's completion for one, stopped working once fibx's was loaded.
	it("leaves the completions of other tools alone", () => {
		const script = `autoload -Uz compinit && compinit -i
			compdef _files othertool
			${loaded}
			print -r -- "\${_comps[othertool]}"`;

		expect(inShell("zsh", ["-f"], script).trim()).toBe("_files");
	});
});

describe.skipIf(!has("fish"))("in fish", () => {
	it("completes commands, their own flags and chains", async () => {
		const { stdout } = await fibx("completion", "fish");
		const file = join(home, "fibx.fish");
		writeFileSync(file, stdout);
		const complete = (line: string) =>
			inShell("fish", ["--no-config"], `source ${file}; complete -C '${line}'`);

		expect(complete("fibx tr")).toMatch(/^trade\t/m);
		expect(complete("fibx auth ")).toMatch(/^connect\t/m);
		expect(complete("fibx quote --chain ")).toMatch(/^monad/m);
		expect(complete("fibx trade --max")).toMatch(/^--max-price-impact/m);
	});
});
