import { beforeEach, describe, expect, it } from "vitest";
import {
	decodeFunctionData,
	decodeFunctionResult,
	encodeFunctionResult,
	erc20Abi,
	getAddress,
	maxUint256,
	multicall3Abi,
	type Address,
	type Hex,
} from "viem";
import { ErrorCode } from "../../lib/errors.js";
import { SUPPORTED_CHAINS } from "../../services/chain/constants.js";
import { AAVE_V3_POOL } from "../../services/defi/constants.js";
import { fibx, fibxJson } from "../../testing/cli.js";
import { FakeNetwork, RpcFailure, type SentTransaction } from "../../testing/network.js";
import { importFreshKey, resetMachine } from "../../testing/wallet.js";

const ROUTER = getAddress(SUPPORTED_CHAINS.base.routerAddress);
const OTHER = getAddress("0x1111111111111111111111111111111111111111");

let network: FakeNetwork;
let wallet: Address;

beforeEach(() => {
	resetMachine();
	wallet = importFreshKey();
	network = new FakeNetwork().install();
});

const approvalIn = ({ data }: SentTransaction) => decodeFunctionData({ abi: erc20Abi, data }).args;

/** Every token but those `fails` picks answers its allowance. */
function loseReads(fails: (index: number) => boolean): void {
	const aggregate = { abi: multicall3Abi, functionName: "aggregate3" } as const;
	network.on("eth_call", (_params, _chain, next) => {
		const results = decodeFunctionResult({ ...aggregate, data: next() as Hex });
		const result = results.map((answer, i) =>
			fails(i) ? { success: false, returnData: "0x" as Hex } : answer
		);
		return encodeFunctionResult({ ...aggregate, result });
	});
}

describe("fibx approvals", () => {
	it("lists what the router and Aave may still take", async () => {
		network.allow("base", "USDC", wallet, "router", 2_500_000n);
		network.allow("base", "DAI", wallet, "aave", maxUint256);

		const { data } = await fibxJson("approvals");

		expect(data).toMatchObject({
			wallet,
			chain: "base",
			approvals: [
				{ token: "USDC", amount: "2.5", spender: "Fibrous router" },
				{ token: "DAI", amount: "unlimited", spender: "Aave V3 pool" },
			],
			unread: [],
		});
	});

	// Some tokens store "unlimited" as a uint96, or count down from it.
	it("knows an unlimited one that was partly spent", async () => {
		network.allow("base", "USDC", wallet, "router", 2n ** 96n - 1n - 5_000_000n);

		await expect(fibxJson("approvals")).resolves.toMatchObject({
			data: { approvals: [{ amount: "unlimited" }] },
		});
	});

	it("gives a command that works on the chain it was asked about", async () => {
		network.allow("monad", "BTC.b", wallet, "router", 5n);

		const { stdout } = await fibx("approvals", "--chain", "monad");

		const [, command] = /Take one back with: fibx (.+)$/m.exec(stdout) ?? [];
		await fibx(...command!.replace("<token>", "BTC.b").split(" "));
		expect(network.sent).toEqual([expect.objectContaining({ chain: "monad" })]);
	});

	it("says so when nothing is approved", async () => {
		const { stdout, exitCode } = await fibx("approvals");

		expect(stdout).toContain("Neither Fibrous nor Aave may spend anything on base.");
		expect(exitCode).toBe(0);
	});

	// "Nothing is approved" is what someone wants to hear after a bad link, so
	// it must not be said about a token nobody could read.
	it("does not say so when some could not be read", async () => {
		loseReads((i) => i === 0);

		const { stdout } = await fibx("approvals");

		expect(stdout).not.toContain("Neither");
		expect(stdout).toContain("Could not read these, so they may be approved: WETH");
	});

	it("fails when none could be read, whatever the tokens are called", async () => {
		network.token("base", "DAI").symbol = "USDC"; // two tokens, one symbol
		loseReads(() => true);

		const { data, exitCode } = await fibxJson("approvals");

		expect(data).toMatchObject({ error: true, code: ErrorCode.RPC_ERROR });
		expect(exitCode).toBe(1);
	});
});

describe("fibx revoke", () => {
	it("sets the allowance of each spender back to zero", async () => {
		network.allow("base", "USDC", wallet, "router", 1_000_000n);
		network.allow("base", "USDC", wallet, "aave", maxUint256);

		const { data, exitCode } = await fibxJson("revoke", "usdc");

		const usdc = network.token("base", "USDC").address;
		expect(network.sent.map(({ to }) => to)).toEqual([usdc, usdc]);
		expect(network.sent.map(approvalIn)).toEqual([
			[ROUTER, 0n],
			[AAVE_V3_POOL, 0n],
		]);
		expect(data.revoked).toMatchObject([
			{ spender: "Fibrous router", allowance: "1", txHash: network.sent[0]!.hash },
			{ spender: "Aave V3 pool", allowance: "unlimited", txHash: network.sent[1]!.hash },
		]);
		expect(exitCode).toBe(0);
		await expect(fibxJson("approvals")).resolves.toMatchObject({ data: { approvals: [] } });
	});

	it("tells a person the same, one spender after the other", async () => {
		network.allow("base", "USDC", wallet, "router", 1_000_000n);
		network.allow("base", "USDC", wallet, "aave", 5_000_000n);

		const { stdout } = await fibx("revoke", "USDC");

		for (const [spender, i] of [
			["Fibrous router", 0],
			["Aave V3 pool", 1],
		] as const) {
			expect(stdout).toMatch(
				new RegExp(`spender +${spender}[^]+?txHash +${network.sent[i]!.hash}`)
			);
		}
		expect(stdout).not.toContain("{");
	});

	it("sends nothing when nothing is approved", async () => {
		const { data, stderr, exitCode } = await fibxJson("revoke", "USDC");

		expect(data).toMatchObject({ token: "USDC", revoked: [] });
		expect(stderr).toContain("No approval of USDC on base");
		expect(exitCode).toBe(0);
		expect(network.sent).toEqual([]);
	});

	it("takes it back from another contract with --spender, and only from that", async () => {
		network.allow("base", "USDC", wallet, OTHER, 7n);
		network.allow("base", "USDC", wallet, "router", 1_000_000n);

		await fibx("revoke", "USDC", "--spender", OTHER);

		expect(network.sent.map(approvalIn)).toEqual([[OTHER, 0n]]);
	});

	// An unset variable. It revoked from the router and Aave instead.
	it("does not take an empty --spender for the usual ones", async () => {
		network.allow("base", "USDC", wallet, "router", 1_000_000n);

		const { data, exitCode } = await fibxJson("revoke", "USDC", "--spender", "");

		expect(data).toMatchObject({ code: ErrorCode.INVALID_ADDRESS });
		expect(exitCode).toBe(2);
		expect(network.sent).toEqual([]);
	});

	it("sends nothing with --simulate, and says what it would do", async () => {
		network.allow("base", "USDC", wallet, "router", 1_000_000n);

		const { data } = await fibxJson("revoke", "USDC", "--simulate");

		expect(data).toMatchObject({
			mode: "SIMULATION (no TX sent)",
			revoked: [{ spender: "Fibrous router", allowance: "1" }],
			estimatedGas: "100000",
			estimatedFee: "0.0000001 ETH",
		});
		expect(network.sent).toEqual([]);
	});

	it("says what went out when it fails half way", async () => {
		network
			.allow("base", "USDC", wallet, "router", 1n)
			.allow("base", "USDC", wallet, "aave", 1n);
		let estimates = 0;
		network.on("eth_estimateGas", (_params, _chain, next) => {
			if (++estimates === 2) throw new RpcFailure(3, "execution reverted: Paused");
			return next();
		});

		const { data, exitCode } = await fibxJson("revoke", "USDC");

		const { hash } = network.sent[0]!;
		expect(network.sent).toHaveLength(1);
		expect(data).toMatchObject({
			code: ErrorCode.SIMULATION_FAILED,
			message: expect.stringMatching(new RegExp(`Paused\\. Sent before that: .*${hash}`)),
			details: { sent: [{ spender: "Fibrous router", txHash: hash }] },
		});
		expect(exitCode).toBe(1);
	});

	it("fails when an allowance cannot be read, rather than leaving it", async () => {
		network.on("eth_call", () => {
			throw new RpcFailure(-32000, "header not found");
		});

		const { data, exitCode } = await fibxJson("revoke", "USDC");

		expect(data).toMatchObject({ error: true });
		expect(exitCode).toBe(1);
	});
});
