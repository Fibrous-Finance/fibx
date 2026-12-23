import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanUp } from "../../lib/cleanup.js";
import { paths } from "../../lib/config.js";
import { loadSession, saveSession, type Session } from "../../services/auth/session.js";
import { fibx, fibxJson } from "../../testing/cli.js";
import { FakeNetwork } from "../../testing/network.js";
import { FakeRelay, type RelayOptions } from "../../testing/relay.js";
import { FakeServer } from "../../testing/server.js";
import { atTerminal, withoutTerminal } from "../../testing/terminal.js";
import { FRIEND, importTestKey, resetMachine, WALLET } from "../../testing/wallet.js";

vi.mock("@walletconnect/sign-client", () => ({
	default: { init: (options: RelayOptions) => relay.init(options) },
}));

let relay: FakeRelay;
let server: FakeServer;

beforeEach(async () => {
	await cleanUp();
	resetMachine();
	new FakeNetwork().install();
	relay = new FakeRelay();
	server = new FakeServer().install();
});

const SESSION_FILE = join(paths.config, "session.json");
const readFile = () => readFileSync(SESSION_FILE, "utf-8");

/** FRIEND's: a key everybody has, like WALLET's. */
const ANOTHER_KEY = "5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";

/** Every way to replace or end a session, and what is there after it. */
const COMMANDS: [name: string, args: string[], after: Partial<Session> | null][] = [
	["connect", ["auth", "connect"], { type: "walletconnect" }],
	["verify", ["auth", "verify", "user@example.com", "123456"], { type: "privy" }],
	[
		"import",
		["auth", "import", "--stdin"],
		{ type: "private-key", walletAddress: FRIEND as string },
	],
	["logout", ["auth", "logout"], null],
];

describe.each(COMMANDS)("auth %s over an imported key", (_name, args, after) => {
	let before: string;

	beforeEach(() => {
		importTestKey();
		before = readFile();
	});

	// The one-time code works once, and a wallet should not be asked to connect
	// to something that then turns it away.
	const expectNothingHappened = () => {
		expect(readFile()).toBe(before);
		expect(server.requests).toEqual([]);
		expect(relay.started).toBe(0);
	};

	// `< key.txt` at a terminal: what is on standard input is not the answer.
	it.each([
		["nobody can be asked", false],
		["nobody can answer", true],
	])("refuses where %s, and names the flag that agrees", async (_where, isTTY) => {
		withoutTerminal(ANOTHER_KEY);
		process.stdout.isTTY = isTTY;

		const { exitCode, stderr } = await fibx(...args);

		expect(exitCode).toBe(1);
		expect(stderr).toMatch(
			new RegExp(`CONFIRMATION_REQUIRED.*private key of ${WALLET}.*--yes`)
		);
		expectNothingHappened();
	});

	// With `2>/dev/null` it waited for the answer to a question nobody saw.
	it("refuses where nobody can see the question", async () => {
		atTerminal();
		process.stderr.isTTY = false;

		const { exitCode, stderr } = await fibx(...args);

		expect(exitCode).toBe(1);
		expect(stderr).toContain("CONFIRMATION_REQUIRED");
		expectNothingHappened();
	});

	it("asks at a terminal, where Enter alone means no", async () => {
		const person = atTerminal();

		const running = fibx(...args);
		await person.answers("Continue?", "\r");
		const { exitCode, stderr } = await running;

		expect(exitCode).toBe(1);
		expect(stderr).toContain("Nothing changed.");
		expectNothingHappened();
	});

	it("goes ahead with --yes", async () => {
		withoutTerminal(ANOTHER_KEY);

		const { exitCode } = await fibx(...args, "--yes");

		expect(exitCode).toBe(0);
		if (after) expect(loadSession()).toMatchObject(after);
		else expect(loadSession()).toBeNull();
	});
});

describe.each(COMMANDS)("auth %s over anything else", (_name, args) => {
	const createdAt = "2026-12-01T00:00:00.000Z";

	it.each([
		["a Privy session", { type: "privy", walletId: "wallet-1", userJwt: "a.b.c" }],
		["a WalletConnect session", { type: "walletconnect", wcTopic: "topic-0" }],
		["no session", null],
	] as const)("does not ask, since signing in brings it back: %s", async (_what, session) => {
		if (session) saveSession({ walletAddress: WALLET, createdAt, ...session });
		withoutTerminal(ANOTHER_KEY);

		const { exitCode } = await fibx(...args);

		expect(exitCode).toBe(0);
	});
});

describe("the question", () => {
	it("takes yes for an answer", async () => {
		importTestKey();
		const person = atTerminal();

		const running = fibx("auth", "logout");
		await person.answers("Continue?", "y\r");

		expect((await running).exitCode).toBe(0);
		expect(loadSession()).toBeNull();
	});

	// An agent's shell can be a terminal too, and it reads stdout.
	it("is not part of the JSON", async () => {
		importTestKey();
		const person = atTerminal();

		const running = fibxJson("auth", "logout");
		await person.answers("Continue?", "y\r");

		await expect(running).resolves.toMatchObject({ exitCode: 0, data: { ok: true } });
	});

	it("takes Ctrl+C for a no", async () => {
		importTestKey();
		const person = atTerminal();

		const running = fibx("auth", "logout");
		await person.answers("Continue?", "\x03");
		const { exitCode, stderr } = await running;

		expect(exitCode).toBe(1);
		expect(stderr).toContain("Cancelled. Nothing changed.");
		expect(loadSession()?.type).toBe("private-key");
	});

	// It may be all that is left of a key, or of nothing. FibX says which it knows.
	it("is asked about a file that cannot be read, without claiming what it held", async () => {
		importTestKey();
		const damaged = readFile().slice(0, 100);
		writeFileSync(SESSION_FILE, damaged);
		withoutTerminal();

		const refused = await fibx("auth", "logout");

		expect(refused.exitCode).toBe(1);
		expect(refused.stderr).toContain("cannot read and that may hold an imported private key");
		expect(readFile()).toBe(damaged);

		expect((await fibx("auth", "logout", "--yes")).exitCode).toBe(0);
		expect(loadSession()).toBeNull();
	});
});
