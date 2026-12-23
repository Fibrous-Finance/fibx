import { formatUnits } from "viem";

/**
 * Where an Aave account stands, in dollars and fractions, and what would change
 * it. Arithmetic only: no RPC, no wallet.
 */
export interface Account {
	/** Only what backs the debt. A supply Aave gives no borrowing power is not in here. */
	collateralUsd: number;
	debtUsd: number;
	availableBorrowsUsd: number;
	/** Averages over the collateral, as fractions: 0.825 is 82.5%. */
	ltv: number;
	liquidationThreshold: number;
	/** Null without debt, where there is nothing to liquidate. Below 1, anyone may. */
	healthFactor: number | null;
}

type AccountData = readonly [
	collateral: bigint,
	debt: bigint,
	availableBorrows: bigint,
	liquidationThreshold: bigint,
	ltv: bigint,
	healthFactor: bigint,
];

/** Aave's dollars have 8 decimals. */
export const toUsd = (value: bigint): number => Number(formatUnits(value, 8));
/** Basis points to a fraction. */
export const toFraction = (value: bigint): number => Number(formatUnits(value, 4));

/** The answer of the pool's getUserAccountData. */
export function readAccount(data: AccountData): Account {
	const [collateral, debt, availableBorrows, liquidationThreshold, ltv, healthFactor] = data;
	return {
		collateralUsd: toUsd(collateral),
		debtUsd: toUsd(debt),
		availableBorrowsUsd: toUsd(availableBorrows),
		ltv: toFraction(ltv),
		liquidationThreshold: toFraction(liquidationThreshold),
		// Aave says 2^256 - 1 here, which printed as a health factor of 1.157e59.
		healthFactor: debt === 0n ? null : Number(formatUnits(healthFactor, 18)),
	};
}

/**
 * What the debt is measured against: each collateral times its own liquidation
 * threshold. The health factor is this over the debt.
 */
const backingOf = (account: Account) => account.collateralUsd * account.liquidationThreshold;

/** The health factor once the debt and its backing have changed by this many dollars. */
export function projectHealthFactor(
	account: Account,
	change: { debtUsd?: number; backingUsd?: number }
): number | null {
	const debt = account.debtUsd + (change.debtUsd ?? 0);
	if (!(debt > 0)) return null;
	return Math.max(0, backingOf(account) + (change.backingUsd ?? 0)) / debt;
}

/**
 * Dollars of one asset that can leave with the health factor still at `floor`.
 * `threshold` is that asset's own liquidation threshold, not the account's
 * average, and zero for a supply that backs nothing.
 */
export function withdrawableUsd(account: Account, threshold: number, floor: number): number {
	if (account.debtUsd === 0 || threshold === 0) return Number.POSITIVE_INFINITY;
	return Math.max(0, backingOf(account) - account.debtUsd * floor) / threshold;
}

/** Dollars that can still be borrowed with the health factor at `floor` or above. */
export function borrowableUsd(account: Account, floor: number): number {
	const room = backingOf(account) / floor - account.debtUsd;
	return Math.max(0, Math.min(account.availableBorrowsUsd, room));
}

/** Two decimals, rounded down: 1.0999 must not read as the 1.10 it falls short of. */
export function formatHealthFactor(healthFactor: number | null): string {
	if (healthFactor === null) return "no debt";
	if (healthFactor > 100) return "over 100";
	return (Math.floor(healthFactor * 100 + 1e-9) / 100).toFixed(2);
}
