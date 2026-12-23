import chalk from "chalk";
import {
	HEALTH_FACTOR_CRITICAL_THRESHOLD,
	HEALTH_FACTOR_WARNING_THRESHOLD,
} from "../../services/defi/constants.js";
import { formatHealthFactor } from "../../services/defi/risk.js";

/** Red where FibX refuses to go, yellow where it warns, so the colour means the same in every command. */
export function paintHealthFactor(healthFactor: number | null): string {
	const text = formatHealthFactor(healthFactor);
	if (healthFactor === null || healthFactor >= HEALTH_FACTOR_WARNING_THRESHOLD) {
		return chalk.green(text);
	}
	return healthFactor < HEALTH_FACTOR_CRITICAL_THRESHOLD ? chalk.red(text) : chalk.yellow(text);
}

/** "no price" where nobody has one: $0.00 beside a real balance is a claim. */
export function formatUsd(value: number | null): string {
	if (value === null) return "no price";
	// Dust is worth showing as dust. A debt that reads $0.00 still blocks a full withdrawal.
	if (value > 0 && value < 0.01) return "<$0.01";
	return value.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

/** Four decimals, or four digits below one, so 0.00012 cbBTC does not become 0.0001 or nothing. */
export function formatTokens(amount: string): string {
	const value = Number(amount);
	return value.toLocaleString(
		"en-US",
		value >= 1 ? { maximumFractionDigits: 4 } : { maximumSignificantDigits: 4 }
	);
}

/** 102.28K, 155.59M. */
export function formatCompact(amount: string): string {
	return Number(amount).toLocaleString("en-US", {
		notation: "compact",
		maximumFractionDigits: 2,
	});
}
