import {
	formatEther,
	isAddressEqual,
	parseEventLogs,
	type Address,
	type Hash,
	type TransactionReceipt,
} from "viem";
import { setTimeout as sleep } from "node:timers/promises";
import { ERC20_ABI, waitForAllowance } from "../chain/erc20.js";
import { waitForSuccess } from "../chain/receipt.js";
import type { Signer } from "../chain/signer.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import { formatAmount } from "../../lib/parseAmount.js";
import { POOL_ABI } from "./abi/aave.js";
import { AAVE_V3_POOL } from "./constants.js";
import { unwrapStep, type AaveAction, type AaveStep, type Market, type Plan } from "./plan.js";
import { readAccount } from "./risk.js";

export const STEP_LABEL: Record<AaveStep, string> = {
	wrap: "Wrap",
	approve: "Approval",
	supply: "Supply",
	borrow: "Borrow",
	repay: "Repayment",
	withdraw: "Withdrawal",
	unwrap: "Unwrap",
};

export interface LandedStep {
	step: AaveStep;
	hash: Hash;
}

export type BroadcastProgress =
	{ stage: "signing"; step: AaveStep } | { stage: "sent"; step: AaveStep; hash: Hash };

interface BroadcastOptions {
	/** Checked before each signature. */
	signal?: AbortSignal;
	onProgress?: (event: BroadcastProgress) => void;
}

export interface Landed {
	/** All of them, in order. */
	steps: LandedStep[];
	/** The action's own transaction, and the block it is in. */
	hash: Hash;
	block: bigint;
	/** What the action moved, in base units. */
	moved: bigint;
}

/** Signs and sends a plan, each transaction once the one before has confirmed. */
export async function broadcast(
	signer: Signer,
	action: AaveAction,
	market: Market,
	plan: Plan,
	{ signal, onProgress }: BroadcastOptions
): Promise<Landed> {
	const { publicClient: client, address: wallet, chain } = signer;
	const steps: LandedStep[] = [];
	let moved = plan.amount;
	let acted: TransactionReceipt | undefined;

	try {
		for (const { step, tx } of plan.steps) {
			onProgress?.({ stage: "signing", step });
			// What the pool paid out, not the wallet's whole WETH balance: some of
			// that may have been there before.
			const next = step === "unwrap" ? unwrapStep(moved, chain).tx : tx;
			const hash = await signer.send(next, { signal, what: STEP_LABEL[step] });
			onProgress?.({ stage: "sent", step, hash });

			const receipt = await waitForSuccess(chain, hash, STEP_LABEL[step]);
			steps.push({ step, hash: receipt.transactionHash });
			if (step === action) {
				acted = receipt;
				moved = amountMoved(receipt, wallet, market.asset) ?? moved;
			}

			if (step === "approve") {
				await waitForAllowance(client, market.asset, wallet, AAVE_V3_POOL, plan.amount);
			} else if (steps.length < plan.steps.length) {
				await waitForBalance(signer, market, moved);
			}
		}
	} catch (error) {
		if (steps.length === 0) throw error;
		throw interrupted(error, steps, market, plan.wrap, moved, chain.nativeSymbol);
	}
	return { steps, hash: acted!.transactionHash, block: acted!.blockNumber, moved };
}

/**
 * What the pool says it paid out or took, for the two actions where that can
 * differ from what was asked. A smart wallet's receipt can hold other people's
 * transactions too, so the event has to be this wallet's.
 */
function amountMoved(
	{ logs }: TransactionReceipt,
	wallet: Address,
	asset: Address
): bigint | undefined {
	return parseEventLogs({ abi: POOL_ABI, eventName: ["Withdraw", "Repay"], logs }).find(
		({ address, args }) =>
			isAddressEqual(address, AAVE_V3_POOL) &&
			isAddressEqual(args.user, wallet) &&
			isAddressEqual(args.reserve, asset)
	)?.args.amount;
}

/**
 * Gives the RPC's nodes a moment to agree that the last step happened: one that
 * lags behind would say the next step fails. Gives up quietly, because that step
 * is estimated before it is signed and says so itself.
 */
async function waitForBalance(signer: Signer, market: Market, needed: bigint): Promise<void> {
	for (let attempt = 0; attempt < 15; attempt++) {
		const held = await signer.publicClient.readContract({
			address: market.asset,
			abi: ERC20_ABI,
			functionName: "balanceOf",
			args: [signer.address],
		});
		if (held >= needed) return;
		await sleep(1_000);
	}
}

/**
 * A failure that is not the whole story: earlier transactions stand.
 *
 * Without them in the message, "it failed" reads as "nothing happened", and
 * trying again withdraws twice, or leaves the ETH as WETH with nobody told.
 */
function interrupted(
	error: unknown,
	landed: LandedStep[],
	{ symbol, decimals }: Market,
	wrapped: bigint,
	moved: bigint,
	nativeSymbol: string
): FibxError {
	const { code, message, details } = explainError(error);
	const done = landed.map(({ step, hash }) =>
		step === "wrap"
			? `wrap ${formatEther(wrapped)} ${nativeSymbol} (${hash})`
			: `${step} ${formatAmount(moved, decimals)} ${symbol} (${hash})`
	);
	const next = landed.some(({ step }) => step === "withdraw")
		? ` The ${symbol} is in the wallet: swap it to ${nativeSymbol} rather than withdrawing again.`
		: " Running this again carries on from there.";
	return new FibxError(
		code,
		`${message} Before that, these went through: ${done.join(", ")}.` +
			// The failed step may yet land, and any of that would then be done twice.
			(code === ErrorCode.TX_UNCONFIRMED ? "" : next),
		{ ...details, completed: landed },
		{ cause: error }
	);
}

/** Read at the block the action landed in, or as `foreseen` where a node does not have it yet. */
export async function healthFactorAt(
	{ publicClient, address }: Signer,
	blockNumber: bigint,
	foreseen: number | null
): Promise<number | null> {
	try {
		const data = await publicClient.readContract({
			address: AAVE_V3_POOL,
			abi: POOL_ABI,
			functionName: "getUserAccountData",
			args: [address],
			blockNumber,
		});
		return readAccount(data).healthFactor;
	} catch {
		return foreseen;
	}
}
