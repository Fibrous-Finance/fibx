import type { Hash, ReplacementReturnType } from "viem";
import { explorerTxUrl, getChainConfig } from "../../services/chain/constants.js";
import { RECEIPT_TIMEOUT_MS } from "../../services/chain/receipt.js";
import { getPublicClient } from "../../services/chain/rpc.js";
import { getTxStatus } from "../../services/chain/tx-status.js";
import { runCommand } from "../../lib/cli-helpers.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { outputResult, type GlobalOptions } from "../../lib/format.js";

export async function txStatusCommand(hash: Hash, opts: GlobalOptions): Promise<void> {
	await runCommand(
		{ doing: "Looking up the transaction...", failed: "No answer about this transaction" },
		async (spinner) => {
			const chain = getChainConfig(opts.chain);
			const client = getPublicClient(chain);
			let current = hash;

			let found = await getTxStatus(chain, current);
			if (found.status === "pending") {
				spinner.text = "Sent, waiting for a block...";
				let replacement: ReplacementReturnType | undefined;
				// Still pending after that is an answer too, not an error.
				await client
					.waitForTransactionReceipt({
						hash: current,
						timeout: RECEIPT_TIMEOUT_MS,
						onReplaced: (event) => {
							replacement = event;
						},
					})
					.catch(() => null);
				// No node knows the old hash any more, and "never sent" is how a
				// swap that went through at a higher fee gets paid for twice.
				if (replacement) {
					const by = replacement.transaction.hash;
					if (replacement.reason !== "repriced") {
						throw new FibxError(
							ErrorCode.TX_REPLACED,
							`This transaction was ${replacement.reason} from the wallet and did not happen: ${by} took its place.`,
							{ txHash: current, replacedBy: by }
						);
					}
					spinner.info(`Sped up from the wallet, as ${by}`);
					current = by;
				}
				found = await getTxStatus(chain, current);
			}
			if (found.status === "not_found") {
				throw new FibxError(
					ErrorCode.TX_NOT_FOUND,
					`No node on ${chain.name} knows this transaction. It was never sent, was dropped, or is on another chain (--chain).`,
					{ txHash: current }
				);
			}

			const { status, ...details } = found;
			spinner.stop();
			return {
				// What this command has always called it.
				status: status === "confirmed" ? "success" : status,
				...details,
				txHash: current,
				explorer: explorerTxUrl(chain, current),
				chain: chain.name,
			};
		},
		(data) => outputResult(data, opts),
		opts
	);
}
