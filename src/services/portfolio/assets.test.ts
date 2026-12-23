import { describe, expect, it } from "vitest";
import { buildChainAssets, sumUsd } from "./assets.js";

const ETH = "0x0000000000000000000000000000000000000000";
const WETH = "0x4200000000000000000000000000000000000006";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const chain = { nativeSymbol: "ETH", nativeTokenAddress: ETH, wrappedNativeAddress: WETH };
const tokens = [
	{ address: WETH, symbol: "WETH", price: "2000" },
	{ address: USDC, symbol: "USDC", price: "1" },
];

const holding = (address: string, balance: string) => ({ token: { address }, balance });

describe("buildChainAssets", () => {
	// Regression: wrapped native used to be skipped outright, so WETH/WHYPE/WMON
	// holdings were invisible and net worth was understated.
	it("counts wrapped native as a holding of its own", () => {
		const assets = buildChainAssets("1", [holding(WETH, "2")], tokens, chain);

		expect(assets).toEqual([
			{ symbol: "WETH", balance: "2", price: 2_000, usdValue: 4_000 },
			{ symbol: "ETH", balance: "1", price: 2_000, usdValue: 2_000 },
		]);
		expect(sumUsd(assets)).toBe(6_000);
	});

	// The other half of the same trade-off: the zero-address placeholder mirrors
	// the native balance, so counting it too would double the native holding.
	it("does not count the native coin twice", () => {
		const assets = buildChainAssets("1", [holding(ETH, "1")], tokens, chain);

		expect(assets).toHaveLength(1);
		expect(sumUsd(assets)).toBe(2_000);
	});

	it("leaves out what the wallet has none of", () => {
		expect(buildChainAssets("0", [holding(USDC, "0")], tokens, chain)).toEqual([]);
	});

	// It said $0.00, and a holding nobody had priced read as a worthless one.
	it("says it does not know a price instead of zero, and lists it last", () => {
		const unlisted = "0xabcdef0123456789abcdef0123456789abcdef01";
		const assets = buildChainAssets(
			"1",
			[holding(unlisted, "123"), holding(USDC, "0.5")],
			[{ address: USDC, symbol: "USDC", price: "1" }],
			chain
		);

		expect(assets).toEqual([
			{ symbol: "USDC", balance: "0.5", price: 1, usdValue: 0.5 },
			{ symbol: "ETH", balance: "1", price: null, usdValue: null },
			{ symbol: "0xabcdef01", balance: "123", price: null, usdValue: null },
		]);
		expect(sumUsd(assets)).toBe(0.5);
	});

	it("matches addresses whatever their case", () => {
		const assets = buildChainAssets("0", [holding(USDC.toUpperCase(), "3")], tokens, chain);

		expect(assets).toEqual([{ symbol: "USDC", balance: "3", price: 1, usdValue: 3 }]);
	});
});
