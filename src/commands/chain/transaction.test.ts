import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { numberToHex, type Address, type Hash } from "viem";
import { ErrorCode } from "../../lib/errors.js";
import { fibx, fibxJson } from "../../testing/cli.js";
import { FakeNetwork, replacementOf } from "../../testing/network.js";
import { FRIEND, importFreshKey, resetMachine } from "../../testing/wallet.js";

let network: FakeNetwork;
let wallet: Address;
let hash: Hash;

beforeEach(async () => {
	resetMachine();
	wallet = importFreshKey();
	network = new FakeNetwork().install();
	await fibx("send", "1", FRIEND);
	hash = network.sent[0]!.hash;
	// Asking about a transaction takes no wallet.
	resetMachine();

	// A chain that moves on: a wait looks again when there is a new block.
	let block = 1;
	network.on("eth_blockNumber", () => numberToHex(block++));
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});
afterEach(() => vi.useRealTimers());

/** Runs it with the time it may wait for a receipt going by at once. */
async function ask(...args: string[]) {
	const asked = fibxJson("tx-status", ...args);
	await vi.advanceTimersByTimeAsync(200_000);
	return asked;
}

describe("fibx tx-status", () => {
	it.each([
		["success", "success"],
		["reverted", "reverted"],
	] as const)("finds one that ended in %s", async (outcome, status) => {
		network.outcome = () => outcome;

		const { data, exitCode } = await ask(hash);

		expect(data).toMatchObject({
			status,
			from: wallet,
			blockNumber: "1",
			gasUsed: String(network.sent[0]!.gas / 2n), // what FakeNetwork has it use
			txHash: hash,
			explorer: `https://basescan.org/tx/${hash}`,
			chain: "base",
		});
		// The question was answered, whatever the answer is.
		expect(exitCode).toBe(0);
	});

	it("waits for one that is still pending", async () => {
		let looks = 0;
		network.on("eth_getTransactionReceipt", (_params, _chain, next) =>
			++looks > 4 ? next() : null
		);

		await expect(ask(hash)).resolves.toMatchObject({
			data: { status: "success" },
			exitCode: 0,
		});
	});

	// Not a failure: read as one, it gets the transaction sent again.
	it("says pending when it is, after a while", async () => {
		network.outcome = () => "pending";

		const { data, exitCode } = await ask(hash);

		expect(data).toMatchObject({ status: "pending", txHash: hash });
		expect(exitCode).toBe(0);
	});

	// No node knows the first hash after that. "It was never sent" is how a swap
	// that went through gets paid for twice.
	it("follows one that the wallet sped up", async () => {
		network.outcome = () => "sped-up";

		const { data, stderr, exitCode } = await ask(hash);

		expect(data).toMatchObject({ status: "success", txHash: replacementOf(hash) });
		expect(stderr).toContain(replacementOf(hash));
		expect(exitCode).toBe(0);
	});

	it("does not take a cancellation for the transaction it cancelled", async () => {
		network.outcome = () => "cancelled";

		const { data, exitCode } = await ask(hash);

		expect(data).toMatchObject({
			code: ErrorCode.TX_REPLACED,
			details: { txHash: hash, replacedBy: replacementOf(hash) },
		});
		expect(exitCode).toBe(1);
	});

	it("exits 1 for one that nobody knows, and says what that can mean", async () => {
		const unknown = `0x${"a".repeat(64)}`;

		const { data, exitCode } = await ask(unknown, "--chain", "monad");

		expect(data).toMatchObject({
			code: ErrorCode.TX_NOT_FOUND,
			message: expect.stringMatching(/on monad .* another chain/),
			details: { txHash: unknown },
		});
		expect(exitCode).toBe(1);
	});

	it.each(["0x12", "abc", `0x${"g".repeat(64)}`, ""])("does not ask about %j", async (typo) => {
		network.requests.length = 0;

		const { data, exitCode } = await ask(typo);

		expect(data).toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
		expect(exitCode).toBe(2);
		expect(network.requests).toEqual([]);
	});
});
