import type { Address } from "viem";
import { describePreview, SIMULATION } from "../chain/simulate.js";
import type { AaveOutcome } from "./aave.js";
import type { AaveMarket } from "./markets.js";
import type { AavePosition } from "./position.js";

/**
 * Aave as JSON: the same from `fibx aave … --json` as from the MCP tools. Each
 * used to write its own, and they had come to differ in which fields they had
 * and in what they called ETH.
 */

const toPercent = (fraction: number) => `${(fraction * 100).toFixed(1)}%`;

/** `healthFactor` is null without debt, where there is nothing to liquidate. */
export function describePosition(wallet: Address, position: AavePosition) {
	return {
		wallet,
		chain: "base",
		healthFactor: position.healthFactor,
		suppliedUSD: position.suppliedUsd,
		totalCollateralUSD: position.collateralUsd,
		totalDebtUSD: position.borrowedUsd,
		netUSD: position.netUsd,
		availableBorrowsUSD: position.availableBorrowsUsd,
		ltv: toPercent(position.ltv),
		liquidationThreshold: toPercent(position.liquidationThreshold),
		supplies: position.supplies,
		borrows: position.borrows,
	};
}

export function describeMarkets(markets: readonly AaveMarket[]) {
	return markets.map((market) => ({
		symbol: market.symbol,
		address: market.address,
		supplyAPY: `${market.supplyApy.toFixed(2)}%`,
		// The rate of a market nobody can borrow from is close to zero, and would
		// be picked as the cheapest one.
		borrowAPY: market.borrowingEnabled ? `${market.borrowApy.toFixed(2)}%` : null,
		borrowingEnabled: market.borrowingEnabled,
		isFrozen: market.frozen,
		isPaused: market.paused,
		totalSupply: market.totalSupply,
		totalBorrow: market.totalBorrow,
		availableLiquidity: market.availableLiquidity,
		supplyCap: market.supplyCap,
		borrowCap: market.borrowCap,
		ltv: toPercent(market.ltv),
		liquidationThreshold: toPercent(market.liquidationThreshold),
	}));
}

export function describeOutcome(outcome: AaveOutcome) {
	const { chain, wrapped, unwrapped, warning } = outcome;
	const terms = {
		action: outcome.action,
		amount: outcome.amount,
		token: outcome.symbol,
		chain: chain.name,
		healthFactorBefore: outcome.healthFactorBefore,
		healthFactorAfter: outcome.healthFactorAfter,
		...(warning ? { warning } : {}),
		...(wrapped ? { wrapped: `${wrapped} ${chain.nativeSymbol}` } : {}),
		...(unwrapped ? { unwrapped: `${unwrapped} ${chain.nativeSymbol}` } : {}),
		steps: outcome.steps,
	};
	if (!outcome.simulated) {
		const { hash, explorer, note } = outcome;
		// "confirmed", where a swap's result only says that it was sent.
		return { status: "confirmed", txHash: hash, ...terms, ...(note ? { note } : {}), explorer };
	}
	return {
		success: true,
		mode: SIMULATION,
		...terms,
		...describePreview(outcome, chain),
	};
}
