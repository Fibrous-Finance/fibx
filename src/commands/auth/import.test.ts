import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanUp } from "../../lib/cleanup.js";
import { paths } from "../../lib/config.js";
import { getPrivateKey, requireSession } from "../../services/auth/session.js";
import { fibx, fibxJson } from "../../testing/cli.js";
import { FakeNetwork } from "../../testing/network.js";
import { FakeRelay, type RelayOptions } from "../../testing/relay.js";
import { atTerminal, withoutTerminal } from "../../testing/terminal.js";
import { resetMachine, WALLET, WALLET_KEY } from "../../testing/wallet.js";

vi.mock("@walletconnect/sign-client", () => ({
	default: { init: (options: RelayOptions) => relay.init(options) },
}));

let relay: FakeRelay;

beforeEach(async () => {
	await cleanUp();
	resetMachine();
	new FakeNetwork().install();
	relay = new FakeRelay();
});

afterEach(() => void vi.unstubAllEnvs());

const SESSION_FILE = join(paths.config, "session.json");
const DIGITS = WALLET_KEY.slice(2);

const importFrom = (piped: string) => {
	withoutTerminal(piped);
	return fibx("auth", "import", "--stdin");
};

describe("auth import --stdin", () => {
	it.each([
		["with 0x", WALLET_KEY],
		["without, as MetaMask exports it", DIGITS],
		["with the newline of a file", `${WALLET_KEY}\n`],
		["with the newline of a Windows file", `${DIGITS}\r\n`],
		["in capitals", `0x${DIGITS.toUpperCase()}`],
	])("takes a key %s, and shows only its address", async (_how, piped) => {
		const { exitCode, stdout, stderr } = await importFrom(piped);

		expect(exitCode).toBe(0);
		expect(stdout).toContain(WALLET);
		expect((stdout + stderr).toLowerCase()).not.toContain(DIGITS);
		expect(getPrivateKey(requireSession())?.toLowerCase()).toBe(WALLET_KEY);
	});

	/**
	 * What was piped in by mistake may be another secret, or this one with a slip.
	 * The last two look like keys and are not on the curve; the library that finds
	 * out says so with the number in the message.
	 */
	it.each([
		["a digit short", DIGITS.slice(1)],
		["a digit long", `${WALLET_KEY}0`],
		["not hexadecimal", `0x${"g".repeat(64)}`],
		["a recovery phrase", "test test test test test test test test test test test junk"],
		["two keys", `${WALLET_KEY}\n${WALLET_KEY}\n`],
		["nothing", ""],
		["too large to be one", "f".repeat(64)],
		["zero", "0".repeat(64)],
	])("refuses what is %s, without repeating it", async (_what, piped) => {
		const { exitCode, stdout, stderr } = await importFrom(piped);

		expect(exitCode).toBe(1);
		expect(stdout).toBe("");
		expect(stderr).toBe(
			"✖ [VALIDATION_ERROR] That is not a private key. One is 64 hexadecimal characters, with or without 0x in front.\n"
		);
		expect(existsSync(SESSION_FILE)).toBe(false);
	});

	it("keeps its warning out of the JSON", async () => {
		withoutTerminal(DIGITS);

		const { data, stderr } = await fibxJson("auth", "import", "--stdin");

		expect(data).toMatchObject({ address: WALLET, type: "private-key" });
		expect(stderr).toContain("fibx policy set");
	});
});

describe("where the key is safe", () => {
	it("is said as it is, with and without a secret of one's own", async () => {
		expect((await importFrom(DIGITS)).stderr).toContain("the key to that lies beside it");

		resetMachine();
		vi.stubEnv("FIBX_SESSION_SECRET", "c0ffee".repeat(11).slice(2));
		const { stderr } = await importFrom(DIGITS);

		expect(stderr).toContain("FIBX_SESSION_SECRET, which has to be set whenever FibX signs");
		expect(stderr).not.toContain("beside it");
	});
});

describe("auth import at a terminal", () => {
	// Not even on Ctrl+T, which has the prompt show what was typed. With --stdin
	// the terminal itself would.
	it.each([
		["", []],
		[", with --stdin too", ["--stdin"]],
	])("asks for the key and never shows it%s", async (_how, options) => {
		const person = atTerminal();

		const importing = fibx("auth", "import", ...options);
		await person.answers("Enter your private key", `${DIGITS}\x14\r`);
		const { exitCode, stdout, stderr } = await importing;

		expect(exitCode).toBe(0);
		expect(stdout).toContain(WALLET);
		expect(stdout + stderr).not.toContain(DIGITS.slice(0, 20));
		expect(requireSession().walletAddress).toBe(WALLET);
	});

	it("asks again for what is not a key", async () => {
		const person = atTerminal();

		const importing = fibx("auth", "import");
		await person.answers("Enter your private key", "0x1234\r");
		// Ctrl+U clears the line, which still holds the first attempt.
		await person.answers("That is not a private key", `\x15${WALLET_KEY}\r`);

		expect((await importing).exitCode).toBe(0);
		expect(requireSession().walletAddress).toBe(WALLET);
	});
});

/** The prompt goes to stderr, and `2>/dev/null` hides it. */
function withHiddenPrompt(): void {
	atTerminal();
	process.stderr.isTTY = false;
}

describe("auth import where nobody can be asked", () => {
	// The prompt waited forever for keys that could not come.
	it.each([
		["without a terminal", withoutTerminal, []],
		["when nobody would see the prompt", withHiddenPrompt, []],
		["when the terminal would show the key instead", withHiddenPrompt, ["--stdin"]],
	])("ends at once and says how to pass the key: %s", async (_when, sit, options) => {
		sit();

		const { exitCode, stderr } = await fibx("auth", "import", ...options);

		expect(exitCode).toBe(1);
		expect(stderr).toContain("fibx auth import --stdin");
	});
});

describe("auth import over a WalletConnect session", () => {
	it("ends the pairing", async () => {
		withoutTerminal();
		await fibx("auth", "connect");
		const topic = requireSession().wcTopic;

		await importFrom(DIGITS);

		expect(relay.ended).toEqual([topic]);
		expect(requireSession().type).toBe("private-key");
	});

	it("leaves it in place when there is no key to replace it with", async () => {
		withoutTerminal();
		await fibx("auth", "connect");

		await importFrom("junk");

		expect(relay.ended).toEqual([]);
		expect(requireSession().type).toBe("walletconnect");
	});
});
