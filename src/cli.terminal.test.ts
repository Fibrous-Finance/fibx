import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeNetwork } from "./testing/network.js";
import { FRIEND, WALLET, WALLET_KEY } from "./testing/wallet.js";

/**
 * What only shows in a real terminal: who gets the keys, and what the libraries
 * underneath print to it. Node cannot open one. Python can, and is on every
 * system FibX is developed on.
 */
const IN_A_TERMINAL =
	"import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))";
const hasPython = spawnSync("python3", ["-c", "import pty"]).status === 0;

let home: string;
let network: FakeNetwork;
let server: Server;
let running: ChildProcess[];

beforeEach(async () => {
	running = [];
	network = new FakeNetwork().install();
	const { fetch } = globalThis;
	server = createServer(async (request, response) => {
		const body = await text(request);
		const answer = await fetch("https://mainnet.base.org", { method: "POST", body });
		response.end(await answer.text());
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;

	home = mkdtempSync(join(tmpdir(), "fibx-home-"));
	const files = {
		"session.json": {
			type: "private-key",
			walletAddress: WALLET,
			privateKey: WALLET_KEY,
			createdAt: "2026-12-01T00:00:00.000Z",
		},
		"config.json": { rpcUrls: { base: `http://127.0.0.1:${port}` } },
		"policy.json": { expiry: "2090-01-01" },
	};
	// Where a Mac and where Linux looks for them.
	for (const directory of ["Library/Preferences/fibx-nodejs", ".config/fibx-nodejs"]) {
		mkdirSync(join(home, directory), { recursive: true });
		for (const [name, content] of Object.entries(files)) {
			writeFileSync(join(home, directory, name), JSON.stringify(content), { mode: 0o600 });
		}
	}
});

afterEach(() => {
	for (const child of running) child.kill("SIGKILL");
	server.closeAllConnections();
	server.close();
	rmSync(home, { recursive: true, force: true });
});

/** `fibx <args>` in a terminal of its own, with nothing of this machine's settings. */
function open(args: string[], env: Record<string, string> = {}) {
	const fibx = [process.execPath, "--import", "tsx", "src/index.ts", ...args];
	const child = spawn(
		"python3",
		["-c", IN_A_TERMINAL, "sh", "-c", 'stty cols 100 rows 30 && exec "$@"', "sh", ...fibx],
		{ env: { PATH: process.env.PATH, HOME: home, TERM: "xterm-256color", ...env } }
	);
	running.push(child);
	let screen = "";
	child.stdout.setEncoding("utf-8").on("data", (chunk: string) => (screen += chunk));
	const closed = once(child, "close") as Promise<[number | null]>;
	return {
		types: (keys: string) => child.stdin.write(keys),
		shows: (wanted: string) =>
			vi.waitFor(() => expect(screen).toContain(wanted), { timeout: 20_000 }),
		closes: async () => ({ exitCode: (await closed)[0], screen }),
	};
}

describe.skipIf(!hasPython)("fibx in a terminal", { timeout: 60_000 }, () => {
	/**
	 * The spinner took the terminal out of the mode in which Ctrl-C is a signal,
	 * and then read no keys. The transaction went out, and the command exited 0.
	 */
	it("stops on Ctrl-C before the transaction goes out", async () => {
		const fibx = open(["send", "1", FRIEND]);
		network.on("eth_estimateGas", async (_params, _chain, next) => {
			fibx.types("\x03");
			await sleep(1_500); // long enough to be too late, if nobody listens
			return next();
		});

		const { exitCode, screen } = await fibx.closes();

		expect(exitCode).toBe(130);
		expect(network.sent).toEqual([]);
		// The spinner hides the cursor, and the shell does not bring it back.
		expect(screen.lastIndexOf("\x1b[?25h")).toBeGreaterThan(screen.lastIndexOf("\x1b[?25l"));
	});

	/** The codes that color what follows them, or make it bold. */
	const colorsIn = (screen: string) =>
		screen
			.split("\x1b[")
			.slice(1)
			.filter((code) => /^[\d;]*m/.test(code));

	/** The help, a question, and a transaction from its spinner to its link. */
	async function printEverything(flags: string[], env?: Record<string, string>) {
		const question = open(["policy", "clear", ...flags], env);
		const others = [["--help"], ["send", "1", FRIEND]].map((args) =>
			open([...args, ...flags], env)
		);
		await question.shows("Remove the whole signing policy?");
		question.types("\r");
		const ends = await Promise.all([question, ...others].map((run) => run.closes()));
		expect(ends.map(({ exitCode }) => exitCode)).toEqual([0, 0, 0]);
		return ends.map(({ screen }) => screen);
	}

	it("prints in color, with the explorer as a link", async () => {
		const screens = await printEverything([]);

		expect(screens.filter((screen) => colorsIn(screen).length === 0)).toEqual([]);
		expect(screens.at(-1)).toContain("\x1b]8;;https://basescan.org/tx/0x");
	});

	// Four libraries do the printing. --no-color reached two of them, and none
	// where FORCE_COLOR was set.
	it.each<[string, string[], Record<string, string>]>([
		["--no-color", ["--no-color"], {}],
		["--no-color against FORCE_COLOR", ["--no-color"], { FORCE_COLOR: "1" }],
		["NO_COLOR", [], { NO_COLOR: "1" }],
	])("prints no color and no link with %s", async (_what, flags, env) => {
		for (const screen of await printEverything(flags, env)) {
			expect(colorsIn(screen)).toEqual([]);
			expect(screen).not.toContain("\x1b]8");
		}
	});
});
