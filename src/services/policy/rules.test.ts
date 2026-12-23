import { describe, expect, it } from "vitest";
import { ErrorCode } from "../../lib/errors.js";
import { FRIEND, WALLET } from "../../testing/wallet.js";
import { applyRule, describeRules, isEmptyPolicy, removeRule, type TokenRef } from "./rules.js";
import { policySchema, type Policy } from "./types.js";

const USDC: TokenRef = {
	address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
	symbol: "USDC",
	decimals: 6,
};
const DAI: TokenRef = {
	address: "0x50c5725949a6f0c72e6c4a641f24049a917db0cb",
	symbol: "DAI",
	decimals: 18,
};
/** USDC as an explorer shows it, and people copy it. */
const USDC_CHECKSUMMED = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const BTCB: TokenRef = {
	address: "0x0555e30da8f98308edb960aa94c0db47230d2b9c",
	symbol: "BTC.b",
	decimals: 8,
};
const USDT0: TokenRef = {
	address: "0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb",
	symbol: "USD₮0",
	decimals: 6,
};
const ETH: TokenRef = {
	address: "0x0000000000000000000000000000000000000000",
	symbol: "ETH",
	decimals: 18,
};

/** One of every kind, as it is typed. */
const EVERY_RULE: [rule: string, value: string, token?: TokenRef][] = [
	["expiry", "2090-01-31"],
	["allowedChains", "base,monad"],
	["maxSlippage", "1.5"],
	["base.maxValue", "0.05"],
	["monad.dailyValue", "10"],
	["hyperevm.maxFee", "0.1"],
	["base.maxToken.USDC", "100.5", USDC],
	["base.maxToken.DAI", "7", DAI],
	["monad.maxToken.BTC.b", "0.01", BTCB],
	["base.dailyToken.USDC", "500", USDC],
	["base.allowedRecipients", `${FRIEND},${WALLET}`],
	["base.allowedDestinations", USDC.address],
];
const all = () => EVERY_RULE.reduce<Policy>((policy, args) => applyRule(policy, ...args), {});

describe("every kind of rule", () => {
	it.each(EVERY_RULE)("%s is listed as it was set, and removed by that name", (...args) => {
		const [rule, value] = args;
		const policy = applyRule({}, ...args);

		// What is stored has to survive being read back, or it blocks everything.
		expect(policySchema.parse(policy)).toEqual(policy);
		expect(describeRules(policy)).toEqual([{ rule, values: value.split(",") }]);
		expect(removeRule(policy, rule)).toEqual({});
	});

	it.each(EVERY_RULE)("%s goes alone when it goes", (rule) => {
		const others = EVERY_RULE.map(([name]) => name).filter((name) => name !== rule);

		const left = describeRules(removeRule(all(), rule)!).map((line) => line.rule);

		expect(left.sort()).toEqual(others.sort());
	});

	// The list a refused name comes back with is the only help an agent sees.
	it("is offered to someone who mistyped one", () => {
		for (const [rule] of EVERY_RULE) {
			const kind = rule.replace(/^(base|monad|hyperevm)\./, "").split(".")[0]!;
			expect(() => applyRule({}, "base.maxGas", "1")).toThrow(kind);
		}
	});
});

describe("setting a rule again", () => {
	it("replaces its value and leaves the other chains alone", () => {
		const policy = { maxValue: { base: "0.05", monad: "10" } };

		expect(applyRule(policy, "base.maxValue", "0.01")).toEqual({
			maxValue: { base: "0.01", monad: "10" },
		});
	});

	// The evaluator stops at a token's first entry, so the new cap used to be
	// listed, and the old one enforced.
	it("replaces a cap written by hand with a checksummed address", () => {
		const cap = { symbol: "USDC", decimals: 6, amount: "100" };
		const policy = { maxToken: { base: { [USDC_CHECKSUMMED]: cap } } };

		expect(describeRules(applyRule(policy, "base.maxToken.USDC", "5", USDC))).toEqual([
			{ rule: "base.maxToken.USDC", values: ["5"] },
		]);
	});

	// A token list that suddenly gives USDC 18 decimals is wrong or hostile, and
	// "50" in those units would be a cap a trillion times higher.
	it("reads the new amount in the decimals the cap already had", () => {
		const policy = applyRule({}, "base.maxToken.USDC", "100", USDC);

		const next = applyRule(policy, "base.maxToken.USDC", "50", { ...USDC, decimals: 18 });

		expect(next.maxToken?.base?.[USDC.address]).toEqual({
			symbol: "USDC",
			decimals: 6,
			amount: "50",
		});
	});
});

describe("removing a rule", () => {
	it("takes every spelling that can set it", () => {
		const policy = applyRule({}, "hyperevm.maxToken.USDT0", "5", USDT0);

		for (const token of [
			"USD₮0",
			"USDT0",
			"usdt0",
			USDT0.address,
			"0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb",
		]) {
			expect(removeRule(policy, `hyperevm.maxToken.${token}`)).toEqual({});
		}
	});

	// Removing either would leave the user believing in the other.
	it("asks which one when two capped tokens share a symbol", () => {
		const impostor = { ...USDC, address: DAI.address };
		const one = applyRule({}, "base.maxToken.USDC", "5", USDC);
		const both = applyRule(one, `base.maxToken.${impostor.address}`, "7", impostor);

		expect(() => removeRule(both, "base.maxToken.USDC")).toThrow(
			expect.objectContaining({ code: ErrorCode.TOKEN_AMBIGUOUS })
		);
		expect(removeRule(both, `base.maxToken.${impostor.address}`)).toEqual(one);
	});

	/**
	 * A script that clears a rule to reach a known state has reached it. That is
	 * a different event from a name FibX does not have, which is a mistake.
	 */
	it("says so when it was not set, instead of failing", () => {
		const policy = applyRule({ maxValue: { monad: "10" } }, "base.maxToken.USDC", "5", USDC);

		for (const rule of [
			"expiry",
			"base.maxValue",
			"monad.maxToken.USDC",
			"base.maxToken.DAI",
		]) {
			expect(removeRule(policy, rule)).toBeNull();
		}
	});
});

describe("a rule FibX does not have", () => {
	it.each([
		["", /Unknown rule/],
		["maxValue", /Unknown rule/],
		["base", /Unknown rule/],
		["base.maxGas", /maxGas/],
		["solana.maxValue", /Unknown chain: solana/],
		["base.expiry", /Unknown rule/],
		// This one used to remove base.maxValue.
		["base.maxValue.typo", /Unknown rule/],
		["base.maxToken", /needs a token/],
		["base.maxToken.", /needs a token/],
	])("is refused: %j", (rule, reason) => {
		expect(() => applyRule({}, rule, "1", USDC)).toThrow(reason);
		expect(() => removeRule({}, rule)).toThrow(reason);
	});
});

/** Storing a value the evaluator will not honour is worse than storing nothing. */
describe("a value FibX would not honour", () => {
	it.each(["", "lots", "-1", "1e3", "1,5", " 1", "1 ", "0x10", ".5", "1.", "١"])(
		"is refused as an amount: %j",
		(value) => {
			expect(() => applyRule({}, "base.maxValue", value)).toThrow(/not a number/);
			expect(() => applyRule({}, "base.maxToken.USDC", value, USDC)).toThrow(/not a number/);
			expect(() => applyRule({}, "maxSlippage", value)).toThrow(/not a number/);
		}
	);

	it("is refused with more decimals than the coin or token has", () => {
		expect(() => applyRule({}, "base.maxValue", `0.${"0".repeat(18)}1`)).toThrow(/18 decimal/);
		expect(() => applyRule({}, "base.dailyToken.USDC", "0.0000001", USDC)).toThrow(/6 decimal/);
	});

	it("is refused as a slippage of more than everything", () => {
		expect(() => applyRule({}, "maxSlippage", "100.1")).toThrow(/at most 100/);
	});

	it.each([
		"next tuesday",
		"2090",
		"2090-13-01",
		"01/31/2090",
		// Date reads the first as January 1, and the second as March 2.
		"2090-01-01 (or so)",
		"2090-02-30",
		"2090-02-30T00:00:00Z",
	])("is refused as an expiry: %j", (value) => {
		expect(() => applyRule({}, "expiry", value)).toThrow(/not a date/);
	});

	it.each(["2020-01-01", "2020-01-01T00:00:00+02:00"])(
		"is refused as an expiry that is over: %s",
		(value) => {
			expect(() => applyRule({}, "expiry", value)).toThrow(/in the past/);
		}
	);

	it.each(["2090-01-31T12:00:00Z", "2090-01-31T12:00+02:00", "2092-02-29"])(
		"is not what %s is",
		(value) => {
			expect(applyRule({}, "expiry", value)).toEqual({ expiry: value });
		}
	);

	it("is refused as a list naming what is not a chain or an address", () => {
		expect(() => applyRule({}, "allowedChains", "base,solana")).toThrow(/solana/);
		for (const rule of ["base.allowedRecipients", "base.allowedDestinations"]) {
			expect(() => applyRule({}, rule, `${FRIEND},0x12`)).toThrow(/"0x12" is not an address/);
		}
	});

	// One wrong character breaks the checksum, and the friend would never be paid.
	it("is refused as an address with a typo in it", () => {
		const typo = FRIEND.replace("3C44", "3D44");

		expect(() => applyRule({}, "base.allowedRecipients", typo)).toThrow(/not an address/);
	});

	/**
	 * An empty list forbids everything. Nobody types `allowedChains ""` to say
	 * that: they mean to remove the rule.
	 */
	it.each(["", ",", " , "])("is refused as an empty list, with the way out: %j", (value) => {
		for (const rule of [
			"allowedChains",
			"base.allowedRecipients",
			"base.allowedDestinations",
		]) {
			expect(() => applyRule({}, rule, value)).toThrow(`clear ${rule}`);
		}
	});

	// Nothing ever moves "the ETH token", so such a cap would hold back nothing.
	it.each([
		["base.maxToken.ETH", "base.maxValue"],
		["base.dailyToken.ETH", "base.dailyValue"],
	])("is refused as %s, which is for %s", (rule, instead) => {
		expect(() => applyRule({}, rule, "1", ETH)).toThrow(`Use ${instead}.`);
	});
});

describe("lists", () => {
	it("may have spaces after the commas", () => {
		expect(applyRule({}, "allowedChains", "base, monad ,")).toEqual({
			allowedChains: ["base", "monad"],
		});
	});
});

/** "Nothing is limited" and "nothing is allowed" are one character apart in the file. */
describe("isEmptyPolicy", () => {
	it.each<[string, Policy]>([
		["no rules", {}],
		["a group without a chain", { maxValue: {} }],
		["a chain without a token", { maxToken: { base: {} } }],
	])("is true of %s", (_what, policy) => {
		expect(isEmptyPolicy(policy)).toBe(true);
	});

	it.each<[string, Policy]>([
		["a list that allows no chain", { allowedChains: [] }],
		["a list that allows no recipient", { allowedRecipients: { base: [] } }],
		["a cap of zero", { maxValue: { base: "0" } }],
	])("is false of %s", (_what, policy) => {
		expect(isEmptyPolicy(policy)).toBe(false);
	});
});
