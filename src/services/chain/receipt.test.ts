import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Hash, PublicClient } from "viem";
import { ErrorCode } from "../../lib/errors.js";
import { FakeNetwork } from "../../testing/network.js";
import { FRIEND, importFreshKey, resetMachine } from "../../testing/wallet.js";
import { requireSession } from "../auth/session.js";
import { getChainConfig } from "./constants.js";
import { waitForSuccess } from "./receipt.js";
import { getPublicClient } from "./rpc.js";
import { createSigner } from "./signer.js";

let network: FakeNetwork;

beforeEach(() => {
	resetMachine();
	importFreshKey();
	network = new FakeNetwork().install();
});

const BASE = getChainConfig("base");

async function sent(): Promise<Hash> {
	const signer = await createSigner(requireSession(), BASE);
	return signer.send({ to: FRIEND, value: 1n });
}

describe("waitForSuccess", () => {
	it("returns the receipt of a transaction that succeeded", async () => {
		const hash = await sent();

		await expect(waitForSuccess(BASE, hash, "Swap")).resolves.toMatchObject({
			status: "success",
			transactionHash: hash,
		});
	});

	// viem resolves for a reverted transaction; the status is only a field.
	it("fails for one that reverted", async () => {
		network.outcome = () => "reverted";
		const hash = await sent();

		await expect(waitForSuccess(BASE, hash, "Swap")).rejects.toMatchObject({
			code: ErrorCode.TX_REVERTED,
			details: { txHash: hash, blockNumber: "1" },
		});
	});
});

const HASH = `0x${"a".repeat(64)}` as const;
const OTHER = `0x${"b".repeat(64)}` as const;

type Wait = PublicClient["waitForTransactionReceipt"];
const viemSays = (wait: (options: Parameters<Wait>[0]) => unknown) =>
	vi.spyOn(getPublicClient(BASE), "waitForTransactionReceipt").mockImplementation(wait as Wait);
afterEach(() => void vi.restoreAllMocks());

describe("waitForSuccess when the transaction was not left alone", () => {
	const replaced = (reason: "repriced" | "replaced" | "cancelled") =>
		viemSays(async ({ onReplaced }) => {
			onReplaced?.({ reason, transaction: { hash: OTHER } } as never);
			return { status: "success", transactionHash: OTHER, blockNumber: 1n };
		});

	// The receipt is of the transaction that landed, so a caller that prints the
	// hash it sent points at one that never will.
	it("returns the receipt of a sped-up one, under its new hash", async () => {
		replaced("repriced");

		await expect(waitForSuccess(BASE, HASH, "Swap")).resolves.toMatchObject({
			transactionHash: OTHER,
		});
	});

	// viem resolves for these too, with the replacement's successful receipt.
	it.each(["cancelled", "replaced"] as const)("fails for one that was %s", async (reason) => {
		replaced(reason);

		await expect(waitForSuccess(BASE, HASH, "Swap")).rejects.toMatchObject({
			code: ErrorCode.TX_REPLACED,
			details: { txHash: HASH, replacedBy: OTHER },
		});
	});
});

describe("waitForSuccess when it cannot find out", () => {
	// "Rate limited, please retry" would be read as "send it again".
	it.each(["timed out", "HTTP 429"])("says so for %s, with the hash", async (problem) => {
		viemSays(() => Promise.reject(new Error(problem)));

		await expect(waitForSuccess(BASE, HASH, "Transfer")).rejects.toMatchObject({
			code: ErrorCode.TX_UNCONFIRMED,
			details: { txHash: HASH },
			message: expect.stringContaining("may still confirm or revert"),
		});
	});
});
