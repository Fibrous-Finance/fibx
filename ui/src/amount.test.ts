import { describe, expect, it } from "vitest";
import { amountSchema } from "../../src/lib/validation.js";
import { amountProblem, exceeds, held, minus, sameAmount } from "./amount.js";

describe("amountProblem", () => {
	// Two copies of one rule: what the field lets through, the server accepts, and
	// what it refuses, it refuses in the same words.
	it.each([
		"1",
		"1.5",
		"1.",
		".5",
		"007",
		"0.000000000000000001",
		"123456789012345678901234567890",
		"1,5",
		"1,000.50",
		"$100",
		"$1,000",
		"1e3",
		"0x10",
		" 1 ",
		"-1",
		"+1",
		"1.2.3",
		"abc",
		"Infinity",
		"",
		".",
		"0",
		"0.000",
	])("judges %o as the server does", (amount) => {
		const server = amountSchema.safeParse(amount);
		expect(amountProblem(amount)).toBe(
			server.success ? null : (server.error.issues[0]?.message ?? "")
		);
	});
});

// Eighteen decimals do not fit a float, and both of these decide what is sent.
describe("arithmetic on amounts", () => {
	it("subtracts to the last digit", () => {
		expect(minus("0.012345678901234567", "0.0001")).toBe("0.012245678901234567");
		expect(minus("10", "1")).toBe("9");
		expect(minus("1.50", "0.5")).toBe("1");
	});

	it("never goes below zero", () => {
		expect(minus("0.00005", "0.0001")).toBe("0");
	});

	it("compares to the last digit", () => {
		expect(exceeds("1.000000000000000001", "1")).toBe(true);
		expect(exceeds("1", "1.0")).toBe(false);
	});

	it("does not call an unreadable balance a shortfall", () => {
		expect(exceeds("1", "n/a")).toBe(false);
	});

	it("knows one amount under two spellings, and no amount at all", () => {
		expect(sameAmount("1", "01.00")).toBe(true);
		expect(sameAmount("1", "1.0000000000000001")).toBe(false);
		expect(sameAmount("", "")).toBe(false);
	});
});

describe("held", () => {
	it("tells none held from not known", () => {
		expect(held({ ETH: "1" }, "eth")).toBe("1");
		expect(held({ ETH: "1" }, "USDC")).toBe("0");
		expect(held(null, "ETH")).toBeUndefined();
	});
});
