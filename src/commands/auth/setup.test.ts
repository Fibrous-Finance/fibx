import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanUp } from "../../lib/cleanup.js";
import { paths } from "../../lib/config.js";
import { loadSession, saveSession } from "../../services/auth/session.js";
import { fibx } from "../../testing/cli.js";
import { FakeNetwork } from "../../testing/network.js";
import { FakeRelay, type RelayOptions } from "../../testing/relay.js";
import { FakeServer } from "../../testing/server.js";
import { atTerminal, withoutTerminal } from "../../testing/terminal.js";
import { importTestKey, resetMachine, WALLET, WALLET_KEY } from "../../testing/wallet.js";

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

const MENU = "How should FibX sign?";
const [WALLET_CONNECT, PRIVY, IMPORT, EXPLAIN, CANCEL] = ["1\r", "2\r", "3\r", "4\r", "5\r"];

describe("choosing how FibX signs", () => {
	it("with an own wallet opens a pairing", async () => {
		const person = atTerminal();

		const setup = fibx("auth", "setup");
		await person.answers(MENU, WALLET_CONNECT);

		expect((await setup).stdout).toContain("wc:topic-1@2");
		expect(loadSession()?.type).toBe("walletconnect");
	});

	it("with a wallet FibX uses on its own asks where to send the code", async () => {
		const person = atTerminal();

		const setup = fibx("auth", "setup");
		await person.answers(MENU, PRIVY);
		await person.answers("Email for the one-time code:", "user@example.com\r");

		expect((await setup).stdout).toContain("fibx auth verify user@example.com <code>");
		expect(server.requests).toMatchObject([{ body: { email: "user@example.com" } }]);
	});

	it("with a private key asks for it, and says once how to limit it", async () => {
		const person = atTerminal();

		const setup = fibx("auth", "setup");
		await person.answers(MENU, IMPORT);
		await person.answers("Enter your private key:", `${WALLET_KEY}\r`);
		const { stdout, stderr } = await setup;

		expect(loadSession()?.type).toBe("private-key");
		expect((stdout + stderr).match(/fibx policy set/g)).toHaveLength(1);
	});

	// The advice is about a wallet that does not exist then, and reads as if the
	// import had worked.
	it("does not say how to limit a key that was not imported", async () => {
		const person = atTerminal();

		const setup = fibx("auth", "setup");
		await person.answers(MENU, IMPORT);
		await person.answers("Enter your private key:", "\x03");
		const { exitCode, stdout, stderr } = await setup;

		expect(exitCode).toBe(1);
		expect(stdout + stderr).not.toContain("fibx policy set");
	});

	// Reading why a combination is unavailable is not a reason to lose the choice.
	it("for what is not available explains why, and asks again", async () => {
		const person = atTerminal();

		const setup = fibx("auth", "setup");
		await person.answers(MENU, EXPLAIN);
		await person.reads("ERC-7715");
		await person.answers(MENU, CANCEL);

		expect((await setup).exitCode).toBe(0);
	});
});

describe("the wallet that is there already", () => {
	it("is named, and stays when the choice is to cancel", async () => {
		importTestKey();
		const person = atTerminal();

		const setup = fibx("auth", "setup");
		await person.reads("Signing now: a private key on this machine");
		await person.reads(WALLET);
		await person.answers(MENU, CANCEL);

		expect((await setup).stdout).toContain("Nothing changed.");
		expect(loadSession()?.walletAddress).toBe(WALLET);
	});

	it("is not said to be signing when its session has expired", async () => {
		const expired = Buffer.from(JSON.stringify({ exp: 1 })).toString("base64url");
		saveSession({
			walletAddress: WALLET,
			createdAt: "2026-12-01T00:00:00.000Z",
			type: "privy",
			walletId: "wallet-1",
			userJwt: `header.${expired}.signature`,
		});
		const person = atTerminal();

		const setup = fibx("auth", "setup");
		await person.answers(MENU, CANCEL);
		const { stdout } = await setup;

		expect(stdout).toMatch(/a Privy wallet.*expired/);
		expect(stdout).not.toContain("Signing now");
	});

	// Signing in again is what the error about such a file tells people to do.
	it("can be replaced when its file is damaged", async () => {
		mkdirSync(paths.config, { recursive: true });
		writeFileSync(join(paths.config, "session.json"), '{"walletAddress":');
		const person = atTerminal();

		const setup = fibx("auth", "setup");
		await person.reads("cannot be read");
		await person.answers(MENU, WALLET_CONNECT);
		await person.answers("Continue?", "y\r");

		expect((await setup).exitCode).toBe(0);
		expect(loadSession()?.type).toBe("walletconnect");
	});
});

/**
 * A terminal on stdout alone is not one that can answer:
 * `foo | fibx auth setup` drew the list and then waited on a pipe forever.
 */
describe("without a terminal", () => {
	it.each([
		["at all", false],
		["to read answers from", true],
	])("%s, names the commands that need none", async (_what, stdout) => {
		withoutTerminal();
		process.stdout.isTTY = stdout;

		const { exitCode, stderr } = await fibx("auth", "setup");

		expect(exitCode).toBe(1);
		for (const command of ["connect", "login <email>", "import"]) {
			expect(stderr).toContain(`fibx auth ${command}`);
		}
	});
});
