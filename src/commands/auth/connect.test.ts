import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanUp } from "../../lib/cleanup.js";
import { loadSession, requireSession, saveSession } from "../../services/auth/session.js";
import { getActiveSession } from "../../services/walletconnect/connect.js";
import { fibx, screen } from "../../testing/cli.js";
import { FakeNetwork } from "../../testing/network.js";
import { FakeRelay, type RelayOptions } from "../../testing/relay.js";
import { withoutTerminal } from "../../testing/terminal.js";
import { importTestKey, resetMachine, WALLET } from "../../testing/wallet.js";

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

const URI = "wc:topic-1@2?relay-protocol=irn&symKey=5ec2e7";
const decline = () => Promise.reject({ code: 5000, message: "User rejected." });
const documents = (stdout: string) =>
	stdout
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line) as unknown);

describe("auth connect", () => {
	it("shows a QR code and the URI, and says when the wallet is there", async () => {
		const { exitCode, stdout, stderr } = await fibx("auth", "connect");

		expect(exitCode).toBe(0);
		expect(stdout).toMatch(/[▀▄█]{10}/);
		expect(stdout).toContain(URI);
		expect(stderr).toContain("Wallet connected");
		expect(loadSession()).toMatchObject({
			type: "walletconnect",
			walletAddress: WALLET,
			wcTopic: "topic-1",
		});
	});

	it("passes on why the wallet declined", async () => {
		relay.onPairing = decline;

		const { exitCode, stderr } = await fibx("auth", "connect");

		expect(exitCode).toBe(1);
		expect(stderr).toContain("Wallet did not approve the connection: User rejected.");
	});
});

/** One compact document per line, errors included: callers parse as they read. */
describe("auth connect --json", () => {
	it("gives the URI while it waits, since nothing can answer without it", async () => {
		let shown = "";
		relay.onPairing = async () => {
			shown = screen.stdout;
			return ["base"];
		};

		const { stdout } = await fibx("auth", "connect", "--json");

		expect(documents(shown)).toEqual([{ uri: URI }]);
		expect(documents(stdout)).toEqual([
			{ uri: URI },
			{ address: WALLET, type: "walletconnect", message: expect.any(String) },
		]);
	});

	it("reports a wallet that declined on a line of its own", async () => {
		relay.onPairing = decline;

		const { exitCode, stdout } = await fibx("auth", "connect", "--json");

		expect(exitCode).toBe(1);
		expect(documents(stdout)).toEqual([
			{ uri: URI },
			{
				error: true,
				code: "WALLET_ERROR",
				message: "Wallet did not approve the connection: User rejected.",
			},
		]);
	});
});

describe("auth connect over another session", () => {
	// Left alone, the first one stays live in the user's wallet.
	it("ends the pairing it replaces, and keeps the keys of the new one", async () => {
		await fibx("auth", "connect");
		await fibx("auth", "connect");
		// Another run, with only what is on disk.
		await cleanUp();

		expect(relay.ended).toEqual(["topic-1"]);
		await expect(getActiveSession(requireSession().wcTopic!)).resolves.toMatchObject({
			topic: "topic-2",
		});
	});

	/**
	 * The first pairing used to be torn down before the second was opened. Nobody
	 * had to approve anything for a wallet that worked to be gone.
	 */
	it.each([
		["the new wallet declines", () => (relay.onPairing = decline)],
		["the relay is down", () => (relay.reachable = false)],
	])("leaves the wallet in use connected when %s", async (_what, fail) => {
		await fibx("auth", "connect");
		fail();

		expect((await fibx("auth", "connect")).exitCode).toBe(1);

		relay.reachable = true;
		await cleanUp();
		expect(relay.ended).toEqual([]);
		await expect(getActiveSession(requireSession().wcTopic!)).resolves.toMatchObject({
			topic: "topic-1",
		});
	});

	// From another terminal, in the minutes a pairing stays open.
	it("does not delete a key that was imported while it waited", async () => {
		relay.onPairing = async () => {
			importTestKey();
			return ["base"];
		};

		const { exitCode, stderr } = await fibx("auth", "connect");

		expect(exitCode).toBe(1);
		expect(stderr).toContain("Nothing was deleted.");
		expect(loadSession()?.type).toBe("private-key");
		expect(relay.ended).toEqual(["topic-1"]);
	});

	it("leaves a Privy session as it was when the wallet declines", async () => {
		saveSession({
			walletAddress: WALLET,
			createdAt: "2026-12-01T00:00:00.000Z",
			type: "privy",
			walletId: "wallet-1",
			userJwt: "a.b.c",
		});
		relay.onPairing = decline;

		await fibx("auth", "connect");

		expect(requireSession().type).toBe("privy");
	});
});
