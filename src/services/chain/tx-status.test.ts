import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Hash } from "viem";
import { ErrorCode } from "../../lib/errors.js";
import { FakeNetwork } from "../../testing/network.js";
import { FRIEND, importFreshKey, resetMachine } from "../../testing/wallet.js";
import { requireSession } from "../auth/session.js";
import { getChainConfig, SUPPORTED_CHAINS, txStatusCommand } from "./constants.js";
import { createSigner } from "./signer.js";
import { getTxStatus, validateHash } from "./tx-status.js";

const BASE = getChainConfig("base");
const [FIRST, SECOND, THIRD] = BASE.rpcUrls.map((url) => new URL(url).host);

let network: FakeNetwork;
let hash: Hash;

beforeEach(async () => {
	resetMachine();
	importFreshKey();
	network = new FakeNetwork().install();
	hash = await (await createSigner(requireSession(), BASE)).send({ to: FRIEND, value: 1n });
});

afterEach(() => void vi.useRealTimers());

/** Endpoints that are behind: they know neither the transaction nor its receipt. */
function behind(...hosts: (string | undefined)[]): void {
	for (const method of ["eth_getTransactionByHash", "eth_getTransactionReceipt"]) {
		network.on(method, (_params, _chain, next, host) => (hosts.includes(host) ? null : next()));
	}
}

describe("getTxStatus", () => {
	it("has the receipt of one that is through", async () => {
		await expect(getTxStatus(BASE, hash)).resolves.toMatchObject({
			status: "confirmed",
			blockNumber: "1",
		});
	});

	it("tells one that waits from one that failed", async () => {
		network.outcome = () => "pending";
		await expect(getTxStatus(BASE, hash)).resolves.toMatchObject({ status: "pending" });

		network.outcome = () => "reverted";
		await expect(getTxStatus(BASE, hash)).resolves.toMatchObject({ status: "reverted" });
	});

	// "Never sent" is read as "send it again". One node said so, and two others
	// had the receipt.
	it("does not take one node's word that a transaction was never sent", async () => {
		behind(FIRST, SECOND);

		await expect(getTxStatus(BASE, hash)).resolves.toMatchObject({ status: "confirmed" });
	});

	it("says so when no endpoint that answers knows it", async () => {
		behind(FIRST, SECOND);
		network.down.add(THIRD!);
		const unknown: Hash = `0x${"9".repeat(64)}`;

		await expect(getTxStatus(BASE, unknown)).resolves.toEqual({ status: "not_found" });
	});

	/**
	 * Monad's nodes show nobody a transaction before it is in a block. "Not found",
	 * a second after sending it, reads as "it was never sent".
	 */
	it("is pending while one that was just signed here is on no node", async () => {
		behind(FIRST, SECOND, THIRD);
		vi.useFakeTimers({ toFake: ["Date"] });

		await expect(getTxStatus(BASE, hash)).resolves.toMatchObject({
			status: "pending",
			to: FRIEND,
		});

		vi.setSystemTime(Date.now() + 5 * 60_000);
		await expect(getTxStatus(BASE, hash)).resolves.toEqual({ status: "not_found" });
	});

	it("does not wait for an endpoint that hangs when another one knows it", async () => {
		const usual = globalThis.fetch;
		network.on("eth_getTransactionReceipt", (_params, _chain, next, host) =>
			host === FIRST ? null : next()
		);
		network.on("eth_getTransactionByHash", (_params, _chain, next, host) =>
			host === FIRST ? null : next()
		);
		vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) =>
			new URL(input instanceof Request ? input.url : input).host === SECOND
				? new Promise(() => {})
				: usual(input, init)
		);

		await expect(getTxStatus(BASE, hash)).resolves.toMatchObject({ status: "confirmed" });
	}, 2_000);

	it("fails when nobody answers, which is not the same", async () => {
		for (const host of [FIRST, SECOND, THIRD]) network.down.add(host!);

		await expect(getTxStatus(BASE, hash)).rejects.toThrow();
	});
});

describe("txStatusCommand", () => {
	it("names every chain but the default one", () => {
		expect(txStatusCommand(SUPPORTED_CHAINS.base, hash)).toBe(`fibx tx-status ${hash}`);
		expect(txStatusCommand(SUPPORTED_CHAINS.hyperevm, hash)).toBe(
			`fibx tx-status ${hash} --chain hyperevm`
		);
	});
});

describe("validateHash", () => {
	it.each(["", "0x12", "f".repeat(64), `0x${"g".repeat(64)}`])("refuses %j", (text) => {
		expect(() => validateHash(text)).toThrow(
			expect.objectContaining({ code: ErrorCode.VALIDATION_ERROR })
		);
	});
});
