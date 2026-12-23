import { explorerTxUrl } from "../../services/chain/constants.js";
import { describePreview, SIMULATION } from "../../services/chain/simulate.js";
import {
	executeSwap,
	receivedAmount,
	type SwapOutcome,
	type SwapProgress,
} from "../../services/trade/swap.js";
import { runCommand, settle } from "../../lib/cli-helpers.js";
import {
	formatPercent,
	outputResult,
	warn,
	type GlobalOptions,
	type Spinner,
} from "../../lib/format.js";

export interface TradeOptions extends GlobalOptions {
	slippage: number;
	minReceived?: string;
	maxPriceImpact?: number;
	approveMax?: boolean;
	simulate?: boolean;
}

/** From here on the number deserves a second look, though the swap still goes through. */
const NOTABLE_IMPACT = 3;

const LABEL = { wrap: "Wrap", unwrap: "Unwrap", swap: "Swap" } as const;

export async function tradeCommand(
	amount: string,
	from: string,
	to: string,
	opts: TradeOptions
): Promise<void> {
	await runCommand(
		{ doing: "Resolving tokens...", failed: "Swap failed" },
		async (spinner) => {
			const outcome = await executeSwap({
				amount,
				from,
				to,
				chain: opts.chain,
				slippage: opts.slippage,
				minReceived: opts.minReceived,
				maxPriceImpact: opts.maxPriceImpact,
				simulate: opts.simulate,
				approveMax: opts.approveMax,
				onProgress: (event) => showProgress(spinner, event, amount, opts.json),
			});
			const { chain, tokenOut, router } = outcome;
			if (outcome.simulated) {
				spinner.succeed("Simulation complete");
				return {
					mode: SIMULATION,
					...terms(outcome),
					requiresApproval: outcome.requiresApproval,
					...(outcome.ran ? {} : { simulated: "approval only" }),
					...describePreview(outcome, chain),
					router,
					chain: chain.name,
				};
			}
			// "confirmed" is a claim about the chain, so it waits for the receipt
			// and fails on a revert. swap_tokens returns the hash at once and
			// leaves the asking to get_tx_status.
			const label = LABEL[outcome.operation];
			const receipt = await settle(spinner, label, outcome.hash, chain);
			spinner.succeed(`${label} confirmed`);
			const received = receivedAmount(receipt, tokenOut);
			return {
				...terms(outcome),
				...(received ? { received: `${received} ${tokenOut.symbol}` } : {}),
				// Not always the hash that was sent: a wallet can speed one up.
				txHash: receipt.transactionHash,
				explorer: explorerTxUrl(chain, receipt.transactionHash),
				router,
				chain: chain.name,
			};
		},
		(result) => outputResult(result, opts),
		opts
	);
}

function showProgress(spinner: Spinner, event: SwapProgress, amount: string, json: boolean): void {
	switch (event.stage) {
		case "resolving":
			return;
		case "routing":
			spinner.text = "Finding the best route...";
			return;
		case "routed": {
			if (json) return;
			const { tokenIn, tokenOut, offer } = event;
			spinner.stop();
			console.log(`\n  ${amount} ${tokenIn.symbol} → ~${offer.amountOut} ${tokenOut.symbol}`);
			console.log(`  At least ${offer.minReceived} ${tokenOut.symbol}, or it reverts`);
			if (offer.priceImpact !== null && offer.priceImpact >= NOTABLE_IMPACT) {
				console.log(warn(`Price impact ${formatPercent(offer.priceImpact)}`));
			}
			console.log();
			spinner.start("Preparing the transaction...");
			return;
		}
		case "approving":
			spinner.text = "Approving the token...";
			return;
		case "approval-sent":
			spinner.info(`Approval sent: ${event.hash}`);
			spinner.start("Waiting for the approval to confirm...");
			return;
		case "approved":
			spinner.succeed("Token approved");
			spinner.start("Checking the price again...");
			return;
		case "sending":
			spinner.text = `Sending ${amount} ${event.tokenIn.symbol} → ${event.tokenOut.symbol}...`;
			return;
	}
}

function terms(outcome: SwapOutcome): Record<string, string> {
	const { tokenIn, tokenOut, operation, amountIn, amountOut } = outcome;
	if (operation !== "swap") {
		return {
			action: LABEL[operation],
			input: `${amountIn} ${tokenIn.symbol}`,
			output: `${amountOut} ${tokenOut.symbol}`,
		};
	}
	return {
		input: `${amountIn} ${tokenIn.symbol}`,
		output: `~${amountOut} ${tokenOut.symbol}`,
		minReceived: `${outcome.minReceived} ${tokenOut.symbol}`,
		priceImpact: formatPercent(outcome.priceImpact),
	};
}
