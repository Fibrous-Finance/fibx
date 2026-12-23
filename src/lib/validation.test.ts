import { describe, expect, it } from "vitest";
import { ErrorCode, FibxError } from "./errors.js";
import {
	MAX_SLIPPAGE_PERCENT,
	MIN_SLIPPAGE_PERCENT,
	parsePercent,
	slippageSchema,
	validateAddress,
	validateAmount,
	validateSlippage,
} from "./validation.js";
import { formatAmount, parseAmount } from "./parseAmount.js";

// Slippage is the floor on what a user receives. The bound lives here rather than
// in the MCP tool schema because the CLI's `--slippage` passes through neither
// that schema nor the app's swap form.
describe("validateSlippage", () => {
	it("returns an ordinary slippage unchanged", () => {
		expect(validateSlippage(0.5)).toBe(0.5);
		expect(validateSlippage(1)).toBe(1);
	});

	it("accepts both ends of the range", () => {
		expect(validateSlippage(MIN_SLIPPAGE_PERCENT)).toBe(MIN_SLIPPAGE_PERCENT);
		expect(validateSlippage(MAX_SLIPPAGE_PERCENT)).toBe(MAX_SLIPPAGE_PERCENT);
	});

	// The fat-finger this bound is for: a 5 typed as a 50, or a flag left
	// unbounded, collapsing the floor to nothing.
	it("refuses a slippage past the ceiling", () => {
		expect(() => validateSlippage(MAX_SLIPPAGE_PERCENT + 0.1)).toThrow(FibxError);
		expect(() => validateSlippage(100)).toThrow(FibxError);
	});

	it("refuses a zero or negative slippage", () => {
		expect(() => validateSlippage(0)).toThrow(FibxError);
		expect(() => validateSlippage(-1)).toThrow(FibxError);
	});

	// A number by typeof, and one that sails past a bare `<= 50`.
	it("refuses NaN", () => {
		expect(() => validateSlippage(Number.NaN)).toThrow(FibxError);
	});

	it("names the range in the message a caller reads", () => {
		expect(() => validateSlippage(100)).toThrow(
			`Slippage must be between ${MIN_SLIPPAGE_PERCENT} and ${MAX_SLIPPAGE_PERCENT} percent`
		);
	});
});

// The MCP tools take this schema and add a default and a description, so a model
// is told of the bound before it calls.
describe("slippageSchema", () => {
	it("is the same bound validateSlippage enforces", () => {
		expect(slippageSchema.safeParse(0.5).success).toBe(true);
		expect(slippageSchema.safeParse(MAX_SLIPPAGE_PERCENT).success).toBe(true);
		expect(slippageSchema.safeParse(MAX_SLIPPAGE_PERCENT + 0.1).success).toBe(false);
		expect(slippageSchema.safeParse(0).success).toBe(false);
	});
});

/**
 * Every surface that takes an amount — trade, send, aave, quote and their MCP
 * tools — validates it here. `,` and `$` used to be stripped before parsing,
 * so a decimal comma traded ten times the amount written.
 */
describe("validateAmount", () => {
	it.each(["1", "1.5", "0.001", ".5", "100"])("accepts %s", (amount) => {
		expect(validateAmount(amount)).toBe(amount);
	});

	it("refuses a decimal comma and says to write a dot", () => {
		expect(() => validateAmount("1,5")).toThrow("write 1.5, not 1,5");
		expect(() => validateAmount("1,000")).toThrow(
			expect.objectContaining({ code: ErrorCode.INVALID_AMOUNT })
		);
	});

	it("refuses a dollar sign rather than reading $100 as 100 tokens", () => {
		expect(() => validateAmount("$100")).toThrow("not dollars");
	});

	it.each(["1e3", "0x10", " 1", "Infinity", "-1", "0", "abc", ""])("refuses %j", (amount) => {
		expect(() => validateAmount(amount)).toThrow(FibxError);
	});

	// zod 4's error.message is the issue list serialised as JSON.
	it("throws the sentence, not zod's JSON", () => {
		expect(() => validateAmount("abc")).toThrow(/^Amount must be/);
	});
});

/** `--slippage` and `--max-price-impact`. parseFloat read the first two as 1. */
describe("parsePercent", () => {
	it.each([
		["0.5", 0.5],
		["1", 1],
		["100", 100],
		["0", 0],
		[".5", 0.5],
	])("reads %s", (raw, percent) => {
		expect(parsePercent(raw, "--slippage")).toBe(percent);
	});

	it.each([
		"1,5",
		"1abc",
		" 1",
		"1 ",
		"",
		"5%",
		"-1",
		"+1",
		"1e1",
		"0x1",
		"NaN",
		"Infinity",
		".",
	])("refuses %j, naming the option", (raw) => {
		expect(() => parsePercent(raw, "--slippage")).toThrow(
			expect.objectContaining({
				code: ErrorCode.VALIDATION_ERROR,
				message: expect.stringMatching(/^--slippage must be a plain number/),
			})
		);
	});
});

/** Nothing sent to a wrong address comes back. EIP-55 gives a typo away. */
describe("validateAddress", () => {
	const ADDRESS = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

	it("accepts a checksum that matches", () => {
		expect(validateAddress(ADDRESS)).toBe(ADDRESS);
	});

	// Explorers and exchanges hand out both.
	it.each([
		["in small letters", ADDRESS.toLowerCase()],
		["in capitals", `0x${ADDRESS.slice(2).toUpperCase()}`],
	])("accepts one %s, which carries no checksum", (_how, address) => {
		expect(validateAddress(address)).toBe(ADDRESS.toLowerCase());
	});

	it.each([
		["a digit changed", ADDRESS.replace("79C8", "79C9")],
		["two digits swapped", ADDRESS.replace("7099", "7909")],
		["one letter in the wrong case", ADDRESS.replace("dc3A", "dc3a")],
	])("refuses one with %s, and says that it is mistyped", (_what, address) => {
		expect(() => validateAddress(address)).toThrow(
			expect.objectContaining({
				code: ErrorCode.INVALID_ADDRESS,
				message: expect.stringMatching(/does not match its checksum.*Copy it again/),
			})
		);
	});

	it.each([
		["too short", ADDRESS.slice(0, -1)],
		["too long", `${ADDRESS}0`],
		["without 0x", ADDRESS.slice(2)],
		["an ENS name", "vitalik.eth"],
		["shortened", "0x7099...79C8"],
		["followed by a space", `${ADDRESS} `],
		["nothing", ""],
	])("refuses what is not an address, and quotes it: %s", (_what, address) => {
		expect(() => validateAddress(address)).toThrow(`Invalid EVM address: "${address.trim()}"`);
	});
});

describe("parseAmount", () => {
	it.each([
		["1.5", 6, 1_500_000n],
		[".5", 6, 500_000n],
		["1.", 6, 1_000_000n],
		["0.000000000000000001", 18, 1n],
		// Past what a float holds.
		["123456789.123456789123456789", 18, 123_456_789_123_456_789_123_456_789n],
		["7", 0, 7n],
	])("converts %s with %i decimals exactly", (amount, decimals, units) => {
		expect(parseAmount(amount, decimals)).toBe(units);
		expect(parseAmount(formatAmount(units, decimals), decimals)).toBe(units);
	});

	it("refuses what it used to rewrite", () => {
		expect(() => parseAmount("1,5", 18)).toThrow(FibxError);
		// parseUnits would round this to 1.000001 USDC.
		expect(() => parseAmount("1.0000005", 6)).toThrow("more decimal places");
	});
});
