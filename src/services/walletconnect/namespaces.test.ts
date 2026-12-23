import { describe, expect, it } from "vitest";
import { buildOptionalNamespaces, firstAccountAddress } from "./namespaces.js";

describe("what FibX asks a wallet for", () => {
	it("covers every offered chain", () => {
		expect(buildOptionalNamespaces().eip155.chains.sort()).toEqual([
			"eip155:143",
			"eip155:8453",
			"eip155:999",
		]);
	});

	// Wallets list these to the user, who should not be asked for leave to sign
	// messages: FibX never does, and the policy could not read one.
	it("is to send transactions, and nothing it does not use", () => {
		expect(buildOptionalNamespaces().eip155.methods).toEqual(["eth_sendTransaction"]);
	});
});

describe("the account a wallet shares", () => {
	const FIRST = "0xAbC0000000000000000000000000000000000001";
	const SECOND = "0xAbC0000000000000000000000000000000000002";

	it.each([
		["in one list", { eip155: { accounts: [`eip155:8453:${FIRST}`, `eip155:143:${SECOND}`] } }],
		["chain by chain", { "eip155:8453": { accounts: [`eip155:8453:${FIRST}`] } }],
		[
			"beside other ecosystems'",
			{
				solana: { accounts: ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp:7S3P4HxJpyyig"] },
				eip155: { accounts: [`eip155:1:${FIRST}`] },
			},
		],
	])("is its first EVM address, %s", (_how, namespaces) => {
		expect(firstAccountAddress(namespaces)).toBe(FIRST);
	});

	// session.json takes nothing else, and refused it with a page of JSON.
	it.each([
		["nothing", {}],
		["no account", { eip155: { accounts: [] } }],
		["something that is not an address", { eip155: { accounts: ["eip155:8453:me"] } }],
	])("is none when the wallet sent %s", (_what, namespaces) => {
		expect(firstAccountAddress(namespaces)).toBeNull();
	});
});
