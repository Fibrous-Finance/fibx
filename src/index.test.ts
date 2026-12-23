import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

let home: string;
beforeEach(() => void (home = mkdtempSync(join(tmpdir(), "fibx-home-"))));
afterEach(() => rmSync(home, { recursive: true, force: true }));

/**
 * The real entry point in a process of its own, since only one shows how it ends.
 *
 * What keeps every other test away from the developer's wallet does not reach in
 * there. So it gets a home directory of its own, and no other variable that could
 * lead back to the real one. `first` is code that runs in it before FibX does.
 */
function start(command: string, first: string): ChildProcessWithoutNullStreams {
	const preload = join(home, "first.mjs");
	writeFileSync(preload, first);
	return spawn(
		process.execPath,
		["--import", "tsx", "--import", preload, "src/index.ts", command],
		{ env: { PATH: process.env.PATH, HOME: home }, timeout: 15_000 }
	);
}

const exitCode = (child: ChildProcessWithoutNullStreams) =>
	new Promise<number | null>((resolve) => child.once("exit", resolve));

describe("the process", { timeout: 30_000 }, () => {
	/**
	 * A relay that takes the connection and never answers leaves the WalletConnect
	 * SDK a socket that nothing can close. `fibx auth logout` said that it was done
	 * and then held the terminal for minutes.
	 */
	it("ends with the command's exit code, whatever is still open", async () => {
		const cleanup = new URL("./lib/cleanup.ts", import.meta.url).href;
		const child = start(
			"address",
			`import { atEnd } from ${JSON.stringify(cleanup)};
			atEnd(async () => void setInterval(() => {}, 1_000));`
		);

		const [code, stderr] = await Promise.all([exitCode(child), text(child.stderr)]);

		expect(stderr).toContain("NOT_AUTHENTICATED");
		expect(code).toBe(1);
	});

	// To the entry point, a server that has started looks like a command that is
	// done.
	it("stays for as long as an MCP client does", async () => {
		// The bundler makes text of the app's document. Node alone cannot load it.
		const loader = `export const load = (url, context, next) =>
			url.endsWith(".html")
				? { format: "module", shortCircuit: true, source: "export default ''" }
				: next(url, context);`;
		const child = start(
			"mcp-start",
			`import { register } from "node:module";
			register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(loader)}`)});`
		);
		const [exit, answers] = [exitCode(child), text(child.stdout)];
		await new Promise<void>((resolve) =>
			child.stderr.on("data", (chunk) => String(chunk).includes("on stdio") && resolve())
		);

		await new Promise((resolve) => setTimeout(resolve, 1_500));
		child.stdin.end('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');

		expect(JSON.parse(await answers)).toMatchObject({ id: 1, result: {} });
		expect(await exit).toBe(0);
	});
});
