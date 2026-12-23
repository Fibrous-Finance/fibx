import { formatEther, type Hex } from "viem";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { assertAllowed } from "../policy/enforce.js";
import type { ChainConfig } from "./constants.js";
import { simulationError } from "./revert.js";
import { isNodeAnswer } from "./rpc.js";
import type { Signer, TxRequest } from "./signer.js";

export interface Preview {
	/** Gas units for every step together. Absent when no endpoint can run them together. */
	gas?: bigint;
	/** gas × gas price, in wei. */
	feeWei?: bigint;
}

/** What every command and tool puts on a result that was not sent. */
export const SIMULATION = "SIMULATION (no TX sent)";

/** `estimatedGas` in gas units, `estimatedFee` in the chain's own coin. */
export function describePreview({ gas, feeWei }: Preview, { nativeSymbol }: ChainConfig) {
	return {
		...(gas === undefined ? {} : { estimatedGas: gas.toString() }),
		...(feeWei === undefined ? {} : { estimatedFee: `${formatEther(feeWei)} ${nativeSymbol}` }),
	};
}

/**
 * Runs transactions, in order, on the current block without sending any, and
 * checks each against the signing policy. Throws what the first failing one
 * would fail with.
 *
 * A step that depends on the one before it — a swap on its approval — can only
 * be run together with it, which takes eth_simulateV1. Where no endpoint has
 * it, only the first one is run, and the gas is left out rather than guessed.
 */
export async function previewTransactions(
	signer: Signer,
	steps: readonly TxRequest[]
): Promise<Preview> {
	const { chain, address, publicClient } = signer;
	const [first, ...rest] = steps;
	const results = rest.length > 0 ? await simulateSteps(signer, steps) : null;
	const each = results?.map(({ gas }) => gas) ?? (first ? [await signer.estimateGas(first)] : []);

	for (const [i, step] of steps.entries()) {
		const gas = each[i];
		assertAllowed({
			chain: chain.name,
			from: address,
			to: step.to,
			value: step.value ?? 0n,
			data: step.data,
			// What it would be signed for, not what it is likely to cost.
			maxFeeWei: gas === undefined ? undefined : await signer.feeLimit(gas),
		});
	}
	if (each.length < steps.length) return {};
	const gas = each.reduce((sum, units) => sum + units, 0n);
	return { gas, feeWei: gas * (await publicClient.getGasPrice()) };
}

export interface StepResult {
	gas: bigint;
	data: Hex;
}

/** Each step's result, or null when no endpoint can run several calls at once. */
export async function simulateSteps(
	signer: Signer,
	steps: readonly TxRequest[]
): Promise<StepResult[] | null> {
	let results;
	try {
		({ results } = await signer.publicClient.simulateCalls({
			account: signer.address,
			calls: steps.map(({ to, data, value }) => ({ to, data, value })),
		}));
	} catch (error) {
		// The request itself failed: unsupported, or the endpoint is down. Only a
		// node that ran it and said no has an answer worth reporting.
		if (isNodeAnswer(error)) throw simulationError(error, signer.chain);
		return null;
	}
	return results.map((result) => {
		if (result.status === "success") return { gas: result.gasUsed, data: result.data };
		throw result.error
			? simulationError(result.error, signer.chain)
			: new FibxError(ErrorCode.SIMULATION_FAILED, "The transaction would revert.");
	});
}
