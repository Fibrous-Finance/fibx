import { chmodSync, mkdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanUp } from "../../lib/cleanup.js";
import { paths } from "../../lib/config.js";
import { ErrorCode } from "../../lib/errors.js";
import { FakeRelay, type RelayOptions } from "../../testing/relay.js";
import { resetMachine, WALLET } from "../../testing/wallet.js";
import { createPairing, endWalletConnectSession, getActiveSession } from "./connect.js";

vi.mock("@walletconnect/sign-client", () => ({
	default: { init: (options: RelayOptions) => relay.init(options) },
}));

let relay: FakeRelay;

beforeEach(async () => {
	await cleanUp();
	resetMachine();
	relay = new FakeRelay();
});

async function pair() {
	const { approval } = await createPairing();
	return approval();
}

describe("a pairing", () => {
	it("resolves to the wallet's address, and is there for the next process", async () => {
		const { topic, address } = await pair();
		await cleanUp();

		expect(address).toBe(WALLET);
		await expect(getActiveSession(topic)).resolves.toMatchObject({ topic });
		expect(relay.started).toBe(2);
	});

	/**
	 * sign-client rejects with the wallet's bare `{ code, message }`, and with the
	 * same shape when the proposal runs out. Read as an Error, both said
	 * "[object Object]".
	 */
	it.each([
		[{ code: 5000, message: "User rejected." }, "the connection: User rejected."],
		[{ code: 0, message: "Proposal expired" }, "the connection: Proposal expired"],
		// Zerion's Cancel. The sentence must not trail a colon.
		[{ code: 5000, message: "" }, "the connection."],
	])("says why the wallet did not approve it: %o", async (answer, reason) => {
		relay.onPairing = () => Promise.reject(answer);

		await expect(pair()).rejects.toMatchObject({
			code: ErrorCode.WALLET_ERROR,
			message: `Wallet did not approve ${reason}`,
		});
	});

	// The reason is whatever the other side sent, and it ends up in a terminal.
	it("takes escape sequences out of the wallet's words", async () => {
		relay.onPairing = () =>
			Promise.reject({ code: 5000, message: "\x1b]52;c;cHduZWQ=\x07No\u202e thanks" });

		await expect(pair()).rejects.toThrow(/: \]52;c;cHduZWQ=No thanks$/);
	});

	it("fails clearly when the relay cannot be reached", async () => {
		relay.reachable = false;

		await expect(createPairing()).rejects.toMatchObject({
			code: ErrorCode.WALLET_ERROR,
			message: expect.stringContaining("Could not open a WalletConnect pairing: Socket"),
		});
	});

	// Nothing would ever use the connection that the wallet goes on listing.
	it("fails when the wallet shares no account, and is over there too", async () => {
		relay.onPairing = () => Promise.resolve([]);

		await expect(pair()).rejects.toMatchObject({
			code: ErrorCode.WALLET_ERROR,
			message: expect.stringContaining("shared no account"),
		});
		expect(relay.ended).toEqual(["topic-1"]);
	});

	// The SDK goes on without its file, and the next command would find nothing.
	// Root writes regardless.
	it.skipIf(process.getuid?.() === 0)("fails when the keys to it cannot be saved", async () => {
		mkdirSync(paths.config, { recursive: true });
		relay.onPairing = async () => {
			chmodSync(paths.config, 0o500);
			return ["base"];
		};
		try {
			await expect(pair()).rejects.toMatchObject({
				code: ErrorCode.WALLET_ERROR,
				message: expect.stringMatching(/could not be saved: EACCES/),
			});
		} finally {
			chmodSync(paths.config, 0o700);
		}
		expect(relay.ended).toEqual(["topic-1"]);
	});
});

describe("getActiveSession", () => {
	it("says how to pair again when the wallet has ended it", async () => {
		await expect(getActiveSession("gone")).rejects.toMatchObject({
			code: ErrorCode.SESSION_EXPIRED,
			message: expect.stringContaining("fibx auth connect"),
		});
	});
});

describe("ending a session", () => {
	afterEach(() => void vi.useRealTimers());

	it("tells the wallet, and drops the keys to it", async () => {
		const { topic } = await pair();

		await endWalletConnectSession(topic);

		expect(relay.ended).toEqual([topic]);
		await expect(getActiveSession(topic)).rejects.toThrow("no longer active");
	});

	it("is no error when the wallet cannot be told, or ended it first", async () => {
		await expect(endWalletConnectSession("gone")).resolves.toBeUndefined();

		const { topic } = await pair();
		relay.reachable = false;
		await expect(endWalletConnectSession(topic)).resolves.toBeUndefined();
	});

	/**
	 * A stall is not a rejection. The SDK retries five times with 15-second
	 * timeouts plus backoff, so a relay that takes the connection and says nothing
	 * would hold the terminal for minutes after the user asked to leave.
	 */
	it.each([
		["is told", () => (relay.onDisconnect = () => new Promise(() => {}))],
		["is connected to", () => (relay.init = () => new Promise(() => {}))],
	])("gives up on a relay that does not answer when it %s", async (_when, stall) => {
		const { topic } = await pair();
		await cleanUp();
		stall();
		vi.useFakeTimers();

		const ended = endWalletConnectSession(topic);
		await vi.advanceTimersByTimeAsync(5_000);

		await expect(ended).resolves.toBeUndefined();
	});
});
