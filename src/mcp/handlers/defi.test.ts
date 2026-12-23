import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Address } from "viem";
import { ErrorCode } from "../../lib/errors.js";
import { FakeAave } from "../../testing/aave.js";
import { connectHost, readJson } from "../../testing/mcp.js";
import { FakeNetwork } from "../../testing/network.js";
import { importFreshKey, resetMachine } from "../../testing/wallet.js";
import { handleAaveAction, handleGetAaveMarkets, handleGetAaveStatus } from "./defi.js";

let network: FakeNetwork;
let aave: FakeAave;
let wallet: Address;

beforeEach(() => {
	resetMachine();
	wallet = importFreshKey();
	network = new FakeNetwork().install();
	aave = new FakeAave(network, wallet);
});

describe("get_aave_status", () => {
	it("reports the whole position, not only its collateral", async () => {
		aave.supply("USDC", "50000").supply("WETH", "1").owe("GHO", "830");

		expect(await handleGetAaveStatus()).toEqual({
			wallet,
			chain: "base",
			healthFactor: 2,
			suppliedUSD: 52_000,
			totalCollateralUSD: 2_000,
			totalDebtUSD: 830,
			netUSD: 51_170,
			availableBorrowsUSD: 770,
			ltv: "80.0%",
			liquidationThreshold: "83.0%",
			supplies: [
				{ symbol: "USDC", amount: "50000", usd: 50_000, usedAsCollateral: false },
				{ symbol: "WETH", amount: "1", usd: 2_000, usedAsCollateral: true },
			],
			borrows: [{ symbol: "GHO", amount: "830", usd: 830 }],
		});
	});
});

describe("get_aave_markets", () => {
	it("gives no rate for what cannot be borrowed, so it is not the cheapest", async () => {
		aave.market("cbETH").borrowRate = 0.00007;

		const { chain, marketCount, markets } = await handleGetAaveMarkets();

		expect({ chain, marketCount }).toEqual({ chain: "base", marketCount: 5 });
		expect(markets.find(({ symbol }) => symbol === "cbETH")).toMatchObject({
			borrowAPY: null,
			borrowingEnabled: false,
		});
		expect(markets.find(({ symbol }) => symbol === "USDC")).toEqual({
			symbol: "USDC",
			address: expect.stringMatching(/^0x833589/i),
			supplyAPY: "2.02%",
			borrowAPY: "5.13%",
			borrowingEnabled: true,
			isFrozen: false,
			isPaused: false,
			totalSupply: "1000000",
			totalBorrow: "400000",
			availableLiquidity: "600000",
			supplyCap: null,
			borrowCap: null,
			ltv: "0.0%",
			liquidationThreshold: "78.0%",
		});
	});
});

describe("aave_action", () => {
	it("previews on the chain: the steps, the cost and the health factor", async () => {
		aave.supply("WETH", "1").owe("USDC", "830");

		const preview = await handleAaveAction({
			action: "borrow",
			amount: "170",
			token: "USDC",
			simulate: true,
		});

		expect(preview).toEqual({
			success: true,
			mode: "SIMULATION (no TX sent)",
			action: "borrow",
			amount: "170",
			token: "USDC",
			chain: "base",
			healthFactorBefore: 2,
			healthFactorAfter: 1.66,
			steps: [{ step: "borrow" }],
			estimatedGas: "200000",
			estimatedFee: "0.0000002 ETH",
		});
		expect(network.sent).toEqual([]);
	});

	it("returns every transaction and tells the client about each as it happens", async () => {
		aave.owe("WETH", "1");
		const report = vi.fn();

		const result = await handleAaveAction(
			{ action: "repay", amount: "max", token: "ETH" },
			{ signal: new AbortController().signal, report }
		);

		const [wrap, approve, repay] = network.sent.map(({ hash }) => hash);
		expect(result).toEqual({
			status: "confirmed",
			txHash: repay,
			action: "repay",
			amount: "1",
			token: "WETH",
			chain: "base",
			healthFactorBefore: 0,
			healthFactorAfter: null,
			wrapped: "1.000100000000000001 ETH",
			steps: [
				{ step: "wrap", hash: wrap },
				{ step: "approve", hash: approve },
				{ step: "repay", hash: repay },
			],
			note: "0.000100000000000001 WETH was wrapped to allow for interest and not needed. It is in the wallet as WETH.",
			explorer: `https://basescan.org/tx/${repay}`,
		});
		expect(report.mock.calls.flat()).toEqual([
			"Reading the Aave market and the position",
			"Checking every transaction before the first is signed",
			"Asking for the wrap to be signed",
			`Wrap sent (${wrap}), waiting for it to confirm`,
			"Asking for the approval to be signed",
			`Approval sent (${approve}), waiting for it to confirm`,
			"Asking for the repayment to be signed",
			`Repayment sent (${repay}), waiting for it to confirm`,
		]);
	});

	it("stops for a client that cancelled", async () => {
		aave.hold("USDC", "100");
		const context = { signal: AbortSignal.abort(), report: () => {} };

		await expect(
			handleAaveAction({ action: "supply", amount: "100", token: "USDC" }, context)
		).rejects.toMatchObject({ code: ErrorCode.CANCELLED });
		expect(network.sent).toEqual([]);
	});
});

describe("aave_action through a client", () => {
	// A chain argument used to be dropped, and the money moved on Base.
	it("refuses a chain Aave is not on", async () => {
		aave.hold("USDC", "100");
		const { call } = await connectHost();

		const result = await call("aave_action", {
			action: "supply",
			amount: "100",
			token: "USDC",
			chain: "monad",
		});

		expect(result.isError).toBe(true);
		expect(network.sent).toEqual([]);
	});

	it("needs accept_risk to come near liquidation, and says so", async () => {
		aave.supply("WETH", "1").owe("USDC", "1300");
		const { call, ask } = await connectHost();
		const borrow = { action: "borrow", amount: "250", token: "USDC" };

		const refused = await call("aave_action", borrow);

		expect(refused.isError).toBe(true);
		expect(readJson(refused)).toMatchObject({
			success: false,
			code: "HEALTH_FACTOR",
			details: { largestSafeAmount: "209" },
		});
		expect(network.sent).toEqual([]);

		expect(await ask("aave_action", { ...borrow, accept_risk: true })).toMatchObject({
			status: "confirmed",
			warning: expect.stringContaining("1.07"),
		});
	});
});
