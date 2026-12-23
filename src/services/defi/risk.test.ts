import { describe, expect, it } from "vitest";
import { maxUint256 } from "viem";
import {
	borrowableUsd,
	formatHealthFactor,
	projectHealthFactor,
	readAccount,
	withdrawableUsd,
	type Account,
} from "./risk.js";

/** 10,000 of collateral at a threshold of 0.8 backs up to 8,000: a health factor of 2. */
const account: Account = {
	collateralUsd: 10_000,
	debtUsd: 4_000,
	availableBorrowsUsd: 3_500,
	ltv: 0.75,
	liquidationThreshold: 0.8,
	healthFactor: 2,
};

describe("readAccount", () => {
	it("decodes dollars, basis points and the health factor", () => {
		const data = [
			10_000n * 10n ** 8n,
			4_000n * 10n ** 8n,
			3_500n * 10n ** 8n,
			8_000n,
			7_500n,
			2n * 10n ** 18n,
		] as const;

		expect(readAccount(data)).toEqual(account);
	});

	// Aave answers 2^256 - 1, which was printed as 1.157e59.
	it("has no health factor without debt", () => {
		const data = [10n ** 12n, 0n, 0n, 8_000n, 7_500n, maxUint256] as const;

		expect(readAccount(data).healthFactor).toBeNull();
	});
});

describe("projectHealthFactor", () => {
	it.each([
		["a borrow", { debtUsd: 4_000 }, 1],
		["a repayment", { debtUsd: -2_000 }, 4],
		["a withdrawal of 1,000 at 0.8", { backingUsd: -800 }, 1.8],
		["a withdrawal of everything", { backingUsd: -8_000 }, 0],
	])("follows %s", (_what, change, expected) => {
		expect(projectHealthFactor(account, change)).toBeCloseTo(expected, 10);
	});

	it("is null once the debt is gone", () => {
		expect(projectHealthFactor(account, { debtUsd: -4_000.5 })).toBeNull();
	});
});

describe("what is left to take", () => {
	// The old figure aimed at 1.0, the liquidation line itself, and divided by the
	// average threshold rather than the one of the asset that leaves.
	it("keeps the floor, at the threshold of the asset that leaves", () => {
		const usd = withdrawableUsd(account, 0.9, 1.1);

		expect(projectHealthFactor(account, { backingUsd: -usd * 0.9 })).toBeCloseTo(1.1, 10);
		expect(usd).toBeCloseTo(4_000, 8);
	});

	it("is everything without debt, or for a supply that backs none", () => {
		expect(withdrawableUsd({ ...account, debtUsd: 0 }, 0.8, 1.1)).toBe(Infinity);
		expect(withdrawableUsd(account, 0, 1.1)).toBe(Infinity);
	});

	it("is nothing, not less, for a position already under the floor", () => {
		const thin = { ...account, debtUsd: 7_900, availableBorrowsUsd: 0 };

		expect(withdrawableUsd(thin, 0.8, 1.1)).toBe(0);
		expect(borrowableUsd(thin, 1.1)).toBe(0);
	});

	it("lets a borrow go as far as the floor or Aave's own limit, whichever is nearer", () => {
		expect(borrowableUsd(account, 1.1)).toBeCloseTo(8_000 / 1.1 - 4_000, 8);
		expect(borrowableUsd({ ...account, availableBorrowsUsd: 500 }, 1.1)).toBe(500);
	});
});

describe("formatHealthFactor", () => {
	it.each([
		[null, "no debt"],
		[1.0999, "1.09"],
		[1.1, "1.10"],
		[1.15, "1.15"],
		[250, "over 100"],
	])("%s reads %s, never better than it is", (value, text) => {
		expect(formatHealthFactor(value)).toBe(text);
	});
});
