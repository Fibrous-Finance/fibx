import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanUp } from "../../lib/cleanup.js";
import { paths, WC_STORAGE_FILE } from "../../lib/config.js";
import { loadSession, saveSession } from "../../services/auth/session.js";
import { fibx, fibxJson } from "../../testing/cli.js";
import { FakeNetwork } from "../../testing/network.js";
import { FakeRelay, type RelayOptions } from "../../testing/relay.js";
import { withoutTerminal } from "../../testing/terminal.js";
import { resetMachine, WALLET } from "../../testing/wallet.js";

vi.mock("@walletconnect/sign-client", () => ({
	default: { init: (options: RelayOptions) => relay.init(options) },
}));

let relay: FakeRelay;

beforeEach(async () => {
	await cleanUp();
	resetMachine();
	new FakeNetwork().install();
	relay = new FakeRelay();
	withoutTerminal();
});

const PAIRING_KEYS = join(paths.config, WC_STORAGE_FILE);

describe("auth logout", () => {
	/**
	 * Clearing session.json alone left the wallet listing FibX as an active
	 * connection, and the keys to it on disk, both indefinitely, under the message
	 * "Logged out. Session cleared."
	 */
	it("ends the pairing in the wallet and leaves nothing of it here", async () => {
		await fibx("auth", "connect");

		const { exitCode, stdout } = await fibx("auth", "logout");

		expect(exitCode).toBe(0);
		expect(stdout).toContain("Logged out.");
		expect(relay.ended).toEqual(["topic-1"]);
		expect(loadSession()).toBeNull();
		expect(existsSync(PAIRING_KEYS)).toBe(false);
	});

	// The user asked to leave, and a relay that is down is no reason to stay.
	it("does so even when the wallet cannot be told", async () => {
		await fibx("auth", "connect");
		relay.reachable = false;

		expect((await fibx("auth", "logout")).exitCode).toBe(0);
		expect(loadSession()).toBeNull();
		expect(existsSync(PAIRING_KEYS)).toBe(false);
	});

	it("is done when nobody is signed in", async () => {
		const { exitCode, data } = await fibxJson("auth", "logout");

		expect(exitCode).toBe(0);
		expect(data).toMatchObject({ ok: true });
	});
});

/**
 * It said "Session cleared" with the session, and maybe a key, still there. Root
 * may delete it regardless.
 */
describe.skipIf(process.getuid?.() === 0)("auth logout that cannot delete the session", () => {
	afterEach(() => chmodSync(paths.config, 0o700));

	it("fails, and says so", async () => {
		saveSession({
			walletAddress: WALLET,
			createdAt: "2026-12-01T00:00:00.000Z",
			type: "privy",
		});
		chmodSync(paths.config, 0o500);

		const { exitCode, stdout, stderr } = await fibx("auth", "logout");

		expect(exitCode).toBe(1);
		expect(stdout).not.toContain("Logged out");
		expect(stderr).toMatch(/permission denied.*session\.json/);
	});
});
