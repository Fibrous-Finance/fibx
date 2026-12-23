import type { Hash, ReplacementReturnType, TransactionReceipt } from "viem";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { txStatusCommand, type ChainConfig } from "./constants.js";
import { getPublicClient } from "./rpc.js";

/** How long a write waits for its receipt. viem's own default, stated so the bound is visible. */
export const RECEIPT_TIMEOUT_MS = 180_000;

/**
 * Waits for a transaction's receipt and fails unless it succeeded.
 *
 * viem's waitForTransactionReceipt resolves for a reverted transaction, and for
 * one the user cancelled or replaced from their wallet — each is a field or a
 * callback, not an error — so a caller that only awaits it reports all three as
 * confirmed. The receipt returned here is of the transaction that landed; its
 * hash differs from `hash` when the wallet sped it up.
 *
 * Any other failure means the outcome is unknown, not that it is bad: the
 * transaction is out and may still land, so the error says so and carries the
 * hash. "Rate limited, please retry" would be read as "send it again".
 */
export async function waitForSuccess(
	chain: ChainConfig,
	hash: Hash,
	what: string
): Promise<TransactionReceipt> {
	let replacement: ReplacementReturnType | undefined;
	let receipt: TransactionReceipt;
	try {
		receipt = await getPublicClient(chain).waitForTransactionReceipt({
			hash,
			confirmations: 1,
			timeout: RECEIPT_TIMEOUT_MS,
			onReplaced: (event) => {
				replacement = event;
			},
		});
	} catch (error) {
		throw new FibxError(
			ErrorCode.TX_UNCONFIRMED,
			`${what} transaction ${hash} was sent, and FibX could not learn its outcome. ` +
				`It may still confirm or revert — check it with \`${txStatusCommand(chain, hash)}\` before sending it again.`,
			{ txHash: hash, chain: chain.name },
			{ cause: error }
		);
	}

	if (replacement && replacement.reason !== "repriced") {
		const by = replacement.transaction.hash;
		throw new FibxError(
			ErrorCode.TX_REPLACED,
			`${what} transaction ${hash} was ${replacement.reason} from the wallet: ${by} took its place. ` +
				`The ${what.toLowerCase()} did not happen.`,
			{ txHash: hash, replacedBy: by }
		);
	}

	if (receipt.status !== "success") {
		throw new FibxError(
			ErrorCode.TX_REVERTED,
			`${what} transaction ${receipt.transactionHash} reverted in block ${receipt.blockNumber}. ` +
				"Nothing changed hands except the gas it spent.",
			{ txHash: receipt.transactionHash, blockNumber: receipt.blockNumber.toString() }
		);
	}
	return receipt;
}
