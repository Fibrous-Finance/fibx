import { describe, expect, it } from "vitest";
import {
	amountsOf,
	buildSwapArgs,
	formatAmountShort,
	formatUsd,
	hasRoute,
	impactSeverity,
	isOld,
	quoteMatchesTerms,
	readImpact,
	routeLabel,
	slippageProblem,
	splitAmountSymbol,
	type QuoteResult,
} from "./quote.js";
import { quote, WALLET } from "./test-utils.js";

const WRAP: QuoteResult = {
	input: "0.025 ETH",
	output: "0.025 WETH",
	rate: "1 ETH = 1 WETH",
	chain: "base",
	operation: "wrap",
};

describe("price impact", () => {
	// Past a point the number stops being trivia and becomes the reason not to swap.
	it("reads a small loss as ordinary, and marks one worth stopping for", () => {
		expect([0.3, 1.4, 7.2].map(impactSeverity)).toEqual(["ok", "warn", "err"]);
	});

	it("knows nothing where a price was missing", () => {
		expect(readImpact(null)).toBeNull();
		expect(readImpact(undefined)).toBeNull();
	});

	// A route can beat the spot price by a little. A quote worth ten times what it
	// costs has a wrong price in it, and was drawn in green.
	it("does not believe a quote worth far more than it costs", () => {
		expect(readImpact(-0.4)).toBe(-0.4);
		expect(readImpact(-900)).toBeNull();
	});
});

describe("isOld", () => {
	it("holds for thirty seconds", () => {
		expect(isOld(Date.now() - 29_000)).toBe(false);
		expect(isOld(Date.now() - 31_000)).toBe(true);
	});

	it("does not trust a time it cannot read", () => {
		expect(isOld(Date.parse("not a date"))).toBe(true);
	});
});

describe("formatUsd", () => {
	it("groups thousands, and draws a dash for a price it does not have", () => {
		expect(formatUsd(2454.11)).toBe("$2,454.11");
		expect(formatUsd(null)).toBe("—");
	});
});

// A balance arrives with eighteen decimals. Drawn whole that pushes the token
// button off the card; through toPrecision it becomes "9.96797e-5".
describe("formatAmountShort", () => {
	it.each([
		["0.000099679682043379", "0.0000996797"],
		["2.453625", "2.45363"],
		["2.450", "2.45"],
		["1", "1"],
		["0", "0"],
		["0.000000000123456789", "0.000000000123457"],
		["1e-7", "0.0000001"],
		// Nothing was sent, and "0" would be an invented balance.
		["", ""],
		["unknown", "unknown"],
	])("draws %o as %o", (amount, drawn) => expect(formatAmountShort(amount)).toBe(drawn));
});

describe("slippageProblem", () => {
	it.each(["0.01", "0.5", "1.", "5"])("accepts %o", (text) =>
		expect(slippageProblem(text)).toBeNull()
	);

	// A "5" that became a "50" would take the floor away, and nothing further on
	// would notice. Refused, because rewriting it would hide what the swap uses.
	it("names the limit when it refuses", () => {
		expect(slippageProblem("50")).toContain("5 or less");
		expect(slippageProblem("5.01")).not.toBeNull();
	});

	it.each(["", "0", "0.001", "-1", "abc", "0,5"])("refuses %o", (text) =>
		expect(slippageProblem(text)).not.toBeNull()
	);
});

describe("routeLabel", () => {
	it("prefers the protocol's name, and falls back to the pool", () => {
		const pool = "0xabcdef1234567890";
		expect(routeLabel({ protocol: 1, displayName: "Uniswap V3", pool })).toBe("Uniswap V3");
		expect(routeLabel({ protocol: 7, pool })).toBe("0xabcd…7890");
	});
});

describe("the two shapes of a quote", () => {
	it("tells a routed swap from a wrap", () => {
		expect(hasRoute(quote())).toBe(true);
		expect(hasRoute(WRAP)).toBe(false);
	});

	it("reads the amounts out of either", () => {
		expect(splitAmountSymbol("0.025 WETH")).toEqual({ amount: "0.025", symbol: "WETH" });
		expect(amountsOf(quote())).toMatchObject({ amountOut: "2450", tokenOut: "USDC" });
		expect(amountsOf(WRAP)).toEqual({
			amountIn: "0.025",
			amountOut: "0.025",
			tokenIn: "ETH",
			tokenOut: "WETH",
		});
	});
});

describe("buildSwapArgs", () => {
	it("carries out the quote, with its floor", () => {
		const args = buildSwapArgs(quote(), {
			wallet: WALLET,
			simulate: true,
			acceptedImpact: null,
		});
		expect(args).toEqual({
			amount: "1",
			from_token: "ETH",
			to_token: "USDC",
			chain: "base",
			wallet: WALLET,
			slippage: 0.5,
			min_received: "2437.75",
			simulate: true,
		});
	});

	it("allows the impact that was accepted, rounded so that the number on screen passes", () => {
		const limit = (acceptedImpact: number | "unknown") =>
			buildSwapArgs(quote(), { wallet: WALLET, simulate: false, acceptedImpact })
				.max_price_impact;
		expect(limit(17.21)).toBe(18);
		expect(limit(15)).toBe(15);
		expect(limit("unknown")).toBe(100);
	});

	it("sends a wrap without the things a wrap has none of", () => {
		expect(
			buildSwapArgs(WRAP, { wallet: WALLET, simulate: false, acceptedImpact: null })
		).toEqual({
			amount: "0.025",
			from_token: "ETH",
			to_token: "WETH",
			chain: "base",
			wallet: WALLET,
		});
	});
});

describe("quoteMatchesTerms", () => {
	const terms = { from: "ETH", to: "USDC", amount: "1", slippage: 0.5 };

	it("accepts the same trade under another spelling", () => {
		expect(quoteMatchesTerms(quote(), terms, "base")).toBe(true);
		expect(quoteMatchesTerms(quote(), { ...terms, from: "eth", amount: "1.0" }, "base")).toBe(
			true
		);
		const byAddress = { ...terms, to: `0x${"8".repeat(40)}` };
		expect(quoteMatchesTerms(quote(), byAddress, "base")).toBe(true);
	});

	it.each([
		["chain", {}, "monad"],
		["token sold", { from: "DAI" }, "base"],
		["token bought", { to: "DAI" }, "base"],
		["amount", { amount: "15" }, "base"],
		["slippage", { slippage: 5 }, "base"],
	])("refuses a quote for another %s", (_what, other, chain) => {
		expect(quoteMatchesTerms(quote(), { ...terms, ...other }, chain)).toBe(false);
	});
});
