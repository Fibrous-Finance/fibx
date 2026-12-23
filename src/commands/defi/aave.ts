import chalk from "chalk";
import type { Address } from "viem";
import { describePreview, SIMULATION } from "../../services/chain/simulate.js";
import {
	executeAave,
	STEP_LABEL,
	validateAaveAmount,
	type AaveAction,
	type AaveOutcome,
	type AaveProgress,
} from "../../services/defi/aave.js";
import { describeMarkets, describeOutcome, describePosition } from "../../services/defi/json.js";
import { getAaveMarkets, type AaveMarket } from "../../services/defi/markets.js";
import { getOwnAavePosition, type AavePosition } from "../../services/defi/position.js";
import { MINT } from "../../lib/brand.js";
import { runCommand } from "../../lib/cli-helpers.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import {
	formatPercent,
	formatResult,
	formatTable,
	outputResult,
	warn,
	type GlobalOptions,
	type Spinner,
} from "../../lib/format.js";
import { formatCompact, formatTokens, formatUsd, paintHealthFactor } from "./format.js";

export interface AaveOptions extends GlobalOptions {
	simulate?: boolean;
	acceptRisk?: boolean;
}

const ACTIONS: readonly string[] = ["supply", "borrow", "repay", "withdraw"];
const isAction = (name: string): name is AaveAction => ACTIONS.includes(name);

/** Throws, before anything starts, for a command line that makes no sense. */
export async function aaveCommand(
	action: string,
	amount: string | undefined,
	token: string | undefined,
	opts: AaveOptions
): Promise<void> {
	assertBase(opts.chain);
	if (action === "status") {
		await runCommand(
			{ doing: "Reading the Aave position...", failed: "Could not read the Aave position" },
			getOwnAavePosition,
			({ wallet, position }) => {
				if (opts.json) outputResult(describePosition(wallet, position), opts);
				else printPosition(wallet, position);
			},
			opts
		);
		return;
	}

	if (action === "markets") {
		await runCommand(
			{ doing: "Reading the Aave markets...", failed: "Could not read the Aave markets" },
			getAaveMarkets,
			(markets) => {
				if (opts.json) console.log(JSON.stringify(describeMarkets(markets), null, 2));
				else printMarkets(markets);
			},
			opts
		);
		return;
	}

	const request = parseRequest(action, amount, token);
	await runCommand(
		{ doing: "Reading the Aave market...", failed: "Aave operation failed" },
		async (spinner) => {
			const outcome = await executeAave({
				...request,
				simulate: opts.simulate,
				acceptRisk: opts.acceptRisk,
				onProgress: (event) => showProgress(spinner, event),
			});
			spinner.succeed(
				outcome.simulated
					? "Simulation complete"
					: `${STEP_LABEL[outcome.action]} confirmed`
			);
			return outcome;
		},
		(outcome) => {
			if (opts.json) outputResult(describeOutcome(outcome), opts);
			else printOutcome(outcome);
		},
		opts
	);
}

/** `--chain monad` used to be ignored, and the money moved on Base. */
function assertBase(chain: string): void {
	if (chain.toLowerCase() === "base") return;
	throw new FibxError(
		ErrorCode.UNSUPPORTED_CHAIN,
		`FibX works with Aave on Base only, not on ${chain}. Leave --chain out, or make it base.`
	);
}

function parseRequest(
	action: string,
	amount: string | undefined,
	token: string | undefined
): { action: AaveAction; amount: string; token: string } {
	if (!isAction(action)) {
		throw new FibxError(
			ErrorCode.VALIDATION_ERROR,
			`Unknown action: ${action}. Use status, markets, ${ACTIONS.join(", ")}.`
		);
	}
	if (!amount || !token) {
		throw new FibxError(
			ErrorCode.VALIDATION_ERROR,
			`Say how much of which token, like \`fibx aave ${action} 100 USDC\`.`
		);
	}
	validateAaveAmount(action, amount);
	return { action, amount, token };
}

function showProgress(spinner: Spinner, event: AaveProgress): void {
	switch (event.stage) {
		case "reading":
			return;
		case "checking":
			spinner.text = "Checking every step before signing...";
			return;
		case "signing":
			spinner.text = `Sending the ${STEP_LABEL[event.step].toLowerCase()}...`;
			return;
		case "sent": {
			// On stderr and at once: a run that is killed while it waits has to
			// leave the hash behind, or it gets repeated.
			const what = STEP_LABEL[event.step];
			spinner.info(`${what} sent: ${event.hash}`);
			spinner.start(`Waiting for the ${what.toLowerCase()} to confirm...`);
			return;
		}
	}
}

function printOutcome(outcome: AaveOutcome): void {
	const { chain, symbol, wrapped, unwrapped, healthFactorBefore, healthFactorAfter } = outcome;
	const coin = chain.nativeSymbol;
	const indebted = healthFactorBefore !== null || healthFactorAfter !== null;
	outputResult(
		{
			mode: outcome.simulated ? SIMULATION : undefined,
			action: STEP_LABEL[outcome.action],
			amount: `${outcome.amount} ${symbol}`,
			wrapped: wrapped && `${wrapped} ${coin} into ${symbol}`,
			unwrapped: unwrapped && `${unwrapped} ${symbol} into ${coin}`,
			healthFactor: indebted
				? `${paintHealthFactor(healthFactorBefore)} → ${paintHealthFactor(healthFactorAfter)}`
				: undefined,
			steps: outcome.steps.map(({ step }) => step).join(", "),
			...(outcome.simulated
				? describePreview(outcome, chain)
				: { txHash: outcome.hash, explorer: outcome.explorer }),
			chain: chain.name,
		},
		{ json: false }
	);
	if (!outcome.simulated && outcome.note) console.log(`\n  ${outcome.note}`);
	if (outcome.warning) console.log(`\n${warn(outcome.warning)}`);
}

function printPosition(wallet: Address, position: AavePosition): void {
	const { supplies, borrows } = position;
	console.log(chalk.bold.hex(MINT)("\n  Aave V3 on Base"));
	console.log(chalk.dim(`  ${wallet}\n`));
	if (supplies.length === 0 && borrows.length === 0) {
		console.log("  Nothing supplied and nothing borrowed.\n");
		return;
	}

	console.log(
		formatResult({
			healthFactor: paintHealthFactor(position.healthFactor),
			supplied: formatUsd(position.suppliedUsd),
			collateral: formatUsd(position.collateralUsd),
			borrowed: formatUsd(position.borrowedUsd),
			net: formatUsd(position.netUsd),
			availableBorrow: formatUsd(position.availableBorrowsUsd),
			ltv: formatPercent(position.ltv * 100),
			liquidationThreshold: formatPercent(position.liquidationThreshold * 100),
		})
	);
	if (supplies.length > 0) {
		console.log(
			`\n${formatTable(
				["Supplied", "Amount", "Value", "Collateral"],
				supplies.map(({ symbol, amount, usd, usedAsCollateral }) => [
					symbol,
					formatTokens(amount),
					formatUsd(usd),
					usedAsCollateral ? "yes" : "no",
				])
			)}`
		);
	}
	if (borrows.length > 0) {
		console.log(
			`\n${formatTable(
				["Borrowed", "Amount", "Value"],
				borrows.map(({ symbol, amount, usd }) => [
					symbol,
					formatTokens(amount),
					formatUsd(usd),
				])
			)}`
		);
	}
	console.log();
}

function printMarkets(markets: readonly AaveMarket[]): void {
	console.log(chalk.bold.hex(MINT)("\n  Aave V3 markets on Base\n"));
	console.log(
		formatTable(
			[
				"Token",
				"Supply APY",
				"Borrow APY",
				"Supplied",
				"Borrowed",
				"Available",
				"LTV",
				"Liq. at",
				"",
			],
			markets.map((market) => [
				market.symbol,
				formatPercent(market.supplyApy),
				market.borrowingEnabled ? formatPercent(market.borrowApy) : "—",
				formatCompact(market.totalSupply),
				formatCompact(market.totalBorrow),
				formatCompact(market.availableLiquidity),
				formatPercent(market.ltv * 100),
				formatPercent(market.liquidationThreshold * 100),
				noteOn(market),
			])
		)
	);
	console.log(
		chalk.dim(
			"\n  Amounts are in tokens. — cannot be borrowed. An LTV of 0% earns interest and backs no borrowing.\n"
		)
	);
}

/** Why a supply or a borrow would be turned down, where the figures alone do not show it. */
function noteOn({ frozen, paused, supplyCap, totalSupply }: AaveMarket): string {
	if (paused) return "paused";
	if (frozen) return "frozen";
	// Interest and the treasury's share count towards the cap as well, so a
	// market within a thousandth of it is full in practice.
	if (supplyCap !== null && Number(totalSupply) >= supplyCap * 0.999) return "supply cap reached";
	return "";
}
