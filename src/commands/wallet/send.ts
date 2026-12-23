import { explorerTxUrl } from "../../services/chain/constants.js";
import { describePreview, SIMULATION } from "../../services/chain/simulate.js";
import { executeSend } from "../../services/trade/send.js";
import { runCommand, settle } from "../../lib/cli-helpers.js";
import { outputResult, type GlobalOptions } from "../../lib/format.js";

export interface SendOptions extends GlobalOptions {
	simulate?: boolean;
}

export async function sendCommand(
	amount: string,
	recipient: string,
	token: string | undefined,
	opts: SendOptions
): Promise<void> {
	await runCommand(
		{ doing: `Preparing the transfer on ${opts.chain}...`, failed: "Transfer failed" },
		async (spinner) => {
			const outcome = await executeSend({
				amount,
				recipient,
				token,
				chain: opts.chain,
				simulate: opts.simulate,
			});
			const { chain, symbol } = outcome;
			if (outcome.simulated) {
				spinner.succeed("Simulation complete");
				return {
					mode: SIMULATION,
					amount: `${amount} ${symbol}`,
					recipient: outcome.recipient,
					...describePreview(outcome, chain),
					chain: chain.name,
				};
			}
			// send_tokens returns the hash at once; the CLI says "confirmed", so it
			// waits for the receipt and fails on a revert.
			const receipt = await settle(spinner, "Transfer", outcome.hash, chain);
			spinner.succeed("Transfer confirmed");
			return {
				amount,
				token: symbol,
				recipient: outcome.recipient,
				// Not always the hash that was sent: a wallet can speed one up.
				txHash: receipt.transactionHash,
				explorer: explorerTxUrl(chain, receipt.transactionHash),
				chain: chain.name,
			};
		},
		(result) => outputResult(result, opts),
		opts
	);
}
