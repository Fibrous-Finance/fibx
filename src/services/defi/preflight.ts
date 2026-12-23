import { decodeFunctionResult, encodeFunctionData, formatEther, parseEther } from "viem";
import type { ChainConfig } from "../chain/constants.js";
import type { Signer } from "../chain/signer.js";
import { simulateSteps, type Preview } from "../chain/simulate.js";
import { assertAllowed } from "../policy/enforce.js";
import { ErrorCode, FibxError, findFibxError } from "../../lib/errors.js";
import { formatAmount } from "../../lib/parseAmount.js";
import { POOL_ABI } from "./abi/aave.js";
import {
	AAVE_V3_POOL,
	HEALTH_FACTOR_CRITICAL_THRESHOLD as FLOOR,
	HEALTH_FACTOR_WARNING_THRESHOLD as COMFORT,
} from "./constants.js";
import type { AaveAction, Market, Plan } from "./plan.js";
import {
	borrowableUsd,
	formatHealthFactor,
	projectHealthFactor,
	readAccount,
	withdrawableUsd,
} from "./risk.js";

/** What a plan costs, and the health factor it leaves. */
export interface Verdict extends Preview {
	healthFactor: number | null;
}

/**
 * Asks everything that can refuse a plan, while refusing it still costs nothing:
 * Aave's rules, the signing policy, the gas, the health factor.
 */
export async function preflight(
	signer: Signer,
	{ action, acceptRisk }: { action: AaveAction; acceptRisk?: boolean },
	market: Market,
	plan: Plan
): Promise<Verdict> {
	const { chain, address, publicClient } = signer;
	const [{ gas, healthFactor }, gasPrice] = await Promise.all([
		rehearse(signer, action, market, plan).catch((error: unknown) => {
			throw inContext(error, action, market);
		}),
		publicClient.getGasPrice(),
	]);

	// The signer adds a margin to the gas and leaves the fee room to rise, a fifth
	// each, and a node wants to see the wallet cover both.
	const ceiling = (units: bigint) => (units * gasPrice * 3n) / 2n;
	plan.steps.forEach(({ tx }, i) => {
		const units = gas?.[i];
		assertAllowed({
			chain: chain.name,
			from: address,
			to: tx.to,
			value: tx.value ?? 0n,
			data: tx.data,
			maxFeeWei: units === undefined ? undefined : ceiling(units),
		});
	});

	const total = gas?.reduce((sum, units) => sum + units, 0n);
	const unmeasured = plan.wrap > 0n ? parseEther(chain.nativeReserve) : 0n;
	assertGasCovered(total === undefined ? unmeasured : ceiling(total), market, plan, chain);

	if (canHarm(action, market) && healthFactor !== null && healthFactor < FLOOR && !acceptRisk) {
		throw tooRisky(action, market, healthFactor);
	}
	return { gas: total, feeWei: total === undefined ? undefined : total * gasPrice, healthFactor };
}

/** A wrap of the whole balance goes through, and then there is nothing to pay for the rest with. */
function assertGasCovered(
	needed: bigint,
	{ heldNative }: Market,
	{ wrap }: Plan,
	{ nativeSymbol }: ChainConfig
): void {
	if (heldNative >= wrap + needed) return;
	const coin = (wei: bigint) => `${formatEther(wei)} ${nativeSymbol}`;
	throw new FibxError(
		ErrorCode.INSUFFICIENT_FUNDS,
		`This needs about ${coin(needed)} for gas` +
			(wrap > 0n ? ` on top of the ${coin(wrap)} to wrap` : "") +
			`, and the wallet has ${coin(heldNative)}.`,
		{ gas: formatEther(needed), held: formatEther(heldNative) }
	);
}

/** Runs the plan on the current block, all of it, and reads the account after the last step. */
async function rehearse(
	signer: Signer,
	action: AaveAction,
	market: Market,
	plan: Plan
): Promise<{ gas?: bigint[]; healthFactor: number | null }> {
	const functionName = "getUserAccountData";
	const account = {
		to: AAVE_V3_POOL,
		data: encodeFunctionData({ abi: POOL_ABI, functionName, args: [signer.address] }),
	};
	const results = await simulateSteps(signer, [...plan.steps.map(({ tx }) => tx), account]);
	if (!results) {
		const gas = await rehearseAlone(signer, action, plan);
		return {
			...(gas === undefined ? {} : { gas: [gas] }),
			healthFactor: workOut(action, market, plan.amount),
		};
	}
	const { data } = results[plan.steps.length]!;
	return {
		gas: results.slice(0, -1).map((result) => result.gas),
		healthFactor: readAccount(decodeFunctionResult({ abi: POOL_ABI, functionName, data }))
			.healthFactor,
	};
}

/**
 * The action by itself, for an endpoint that cannot run several transactions at
 * once. Returns its gas when it is all there is to do.
 *
 * With a wrap or an approval still to come, the transfer in it has to fail. Aave
 * applies its own rules before it gets that far, so what it refuses by name is
 * real, and a missing balance or allowance is not.
 */
async function rehearseAlone(
	signer: Signer,
	action: AaveAction,
	{ steps }: Plan
): Promise<bigint | undefined> {
	const { tx } = steps.find(({ step }) => step === action)!;
	try {
		const gas = await signer.estimateGas(tx);
		return steps.length === 1 ? gas : undefined;
	} catch (error) {
		const known = findFibxError(error);
		const onlyTheTransfer =
			known !== null &&
			known.details?.revert === undefined &&
			[ErrorCode.SIMULATION_FAILED, ErrorCode.INSUFFICIENT_FUNDS].includes(known.code);
		if (steps[0]!.step !== action && onlyTheTransfer) return undefined;
		throw error;
	}
}

/** The health factor by arithmetic, where no endpoint would run the plan to read it. */
function workOut(action: AaveAction, market: Market, amount: bigint): number | null {
	const { account, decimals, priceUsd, threshold } = market;
	const usd = Number(formatAmount(amount, decimals)) * priceUsd;
	switch (action) {
		case "borrow":
			return projectHealthFactor(account, { debtUsd: usd });
		case "repay":
			return projectHealthFactor(account, { debtUsd: -usd });
		case "withdraw":
			return projectHealthFactor(account, { backingUsd: -usd * threshold });
		case "supply":
			// Whether a first supply counts as collateral is Aave's to decide. It
			// never lowers the health factor, so today's is the honest floor.
			return account.healthFactor;
	}
}

/** Supply and repay only make a position safer, and a supply that backs nothing can leave without touching it. */
const canHarm = (action: AaveAction, { threshold }: Market) =>
	action === "borrow" || (action === "withdraw" && threshold > 0);

/** For a borrow or a withdrawal that is allowed, and still ends close to liquidation. */
export function warningFor(
	action: AaveAction,
	market: Market,
	healthFactor: number | null
): string | undefined {
	if (!canHarm(action, market) || healthFactor === null || healthFactor >= COMFORT) {
		return undefined;
	}
	return (
		`The health factor ends at ${formatHealthFactor(healthFactor)}. The position is liquidated below 1, ` +
		`and from under ${COMFORT} an ordinary price move can take it there.`
	);
}

function tooRisky(action: AaveAction, market: Market, after: number): FibxError {
	const before = market.account.healthFactor;
	const { most, advice } = roomLeft(action, market);
	return new FibxError(
		ErrorCode.HEALTH_FACTOR,
		`This would leave the health factor at ${formatHealthFactor(after)}` +
			(before === null ? "" : `, from ${formatHealthFactor(before)}`) +
			`. Below 1 the position is liquidated, and FibX stops at ${FLOOR}. ${advice} ` +
			"To go lower all the same, say so with --accept-risk (over MCP: accept_risk, once the user has agreed).",
		{ healthFactorBefore: before, healthFactorAfter: after, largestSafeAmount: most }
	);
}

/** Aave's refusal, with what it means for this request where the reason alone does not say. */
function inContext(error: unknown, action: AaveAction, market: Market): unknown {
	const known = findFibxError(error);
	switch (known?.details?.revert) {
		case "LtvValidationFailed":
			return new FibxError(
				known.code,
				action === "borrow"
					? "Nothing this wallet has in Aave can be borrowed against. Either nothing is supplied, " +
							"or Aave gives what is an LTV of 0: see `fibx aave markets`."
					: "Aave no longer lends against part of this collateral (its LTV is 0), and holds the rest back " +
							"until that part is withdrawn. Withdraw it first, or repay the debt.",
				known.details,
				{ cause: error }
			);
		case "HealthFactorLowerThanLiquidationThreshold":
		case "CollateralCannotCoverNewBorrow": {
			const { most, advice } = roomLeft(action, market);
			return new FibxError(
				known.code,
				`${known.message} ${advice}`,
				{
					...known.details,
					healthFactorBefore: market.account.healthFactor,
					largestSafeAmount: most,
				},
				{ cause: error }
			);
		}
		default:
			return error;
	}
}

/** How much the health factor has room for, and the sentence that says so. */
function roomLeft(action: AaveAction, market: Market): { most: string; advice: string } {
	const { account, decimals, liquidity, priceUsd, supplied, symbol, threshold } = market;
	const borrowing = action === "borrow";
	const usd = borrowing
		? borrowableUsd(account, FLOOR)
		: withdrawableUsd(account, threshold, FLOOR);
	const onHand = borrowing || liquidity < supplied ? liquidity : supplied;
	const most = roundDown(
		Math.min(usd / priceUsd, Number(formatAmount(onHand, decimals))),
		decimals
	);
	if (most === "0") {
		const first = borrowing ? "Supply more collateral or repay" : "Repay";
		return { most, advice: `${first} some of the debt first.` };
	}
	const verb = borrowing ? "borrowed" : "withdrawn";
	return {
		most,
		advice: `Up to ${most} ${symbol} can be ${verb} with the health factor at ${FLOOR} or above.`,
	};
}

/** Rounded down to four digits, which leaves the price some room to move before anyone uses it. */
function roundDown(value: number, decimals: number): string {
	if (!(value > 0)) return "0";
	const exponent = Math.max(-decimals, Math.floor(Math.log10(value)) - 3);
	const unit = 10 ** exponent;
	const digits = (Math.floor(value / unit) * unit).toFixed(Math.max(0, -exponent));
	return digits.includes(".") ? digits.replace(/\.?0+$/, "") : digits;
}
