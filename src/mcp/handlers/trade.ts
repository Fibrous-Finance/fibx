import { describePreview, SIMULATION } from "../../services/chain/simulate.js";
import { executeSwap, type SwapProgress } from "../../services/trade/swap.js";
import type { ToolContext } from "../tools/as-tool.js";

function describeProgress(event: SwapProgress): string {
	switch (event.stage) {
		case "resolving":
			return "Resolving the tokens";
		case "routing":
			return "Finding the best route";
		case "routed":
			return `Route found: ${event.offer.amountOut} ${event.tokenOut.symbol}`;
		case "approving":
			return "Asking for the token approval";
		case "approval-sent":
			return `Approval sent (${event.hash}), waiting for it to confirm`;
		case "approved":
			return "Approval confirmed";
		case "sending":
			return `Asking for the ${event.operation} to be signed`;
	}
}

export interface SwapArgs {
	amount: string;
	from_token: string;
	to_token: string;
	chain: string;
	slippage: number;
	min_received?: string;
	max_price_impact?: number;
	wallet?: string;
	simulate?: boolean;
}

export async function handleSwapTokens(args: SwapArgs, { signal, report }: ToolContext) {
	const outcome = await executeSwap({
		amount: args.amount,
		from: args.from_token,
		to: args.to_token,
		chain: args.chain,
		slippage: args.slippage,
		minReceived: args.min_received,
		maxPriceImpact: args.max_price_impact,
		wallet: args.wallet,
		simulate: args.simulate,
		signal,
		onProgress: (event) => report(describeProgress(event)),
	});
	const { chain } = outcome;
	const terms = {
		operation: outcome.operation,
		amountIn: outcome.amountIn,
		amountOut: outcome.amountOut,
		minReceived: outcome.minReceived,
		tokenIn: outcome.tokenIn.symbol,
		tokenOut: outcome.tokenOut.symbol,
		router: outcome.router,
		chain: chain.name,
	};

	if (!outcome.simulated) return { txHash: outcome.hash, ...terms, explorer: outcome.explorer };
	return {
		success: true,
		mode: SIMULATION,
		...terms,
		requiresApproval: outcome.requiresApproval,
		...(outcome.ran ? {} : { simulated: "approval only" }),
		priceImpact: outcome.priceImpact,
		...describePreview(outcome, chain),
	};
}
