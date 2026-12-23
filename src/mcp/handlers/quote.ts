import { getQuote } from "../../services/trade/quote.js";

export interface QuoteArgs {
	amount: string;
	from_token: string;
	to_token: string;
	chain: string;
	slippage?: number;
}

export async function handleGetQuote(args: QuoteArgs) {
	const q = await getQuote({
		amount: args.amount,
		from: args.from_token,
		to: args.to_token,
		chain: args.chain,
		slippage: args.slippage,
	});
	const [from, to] = [q.tokenIn.symbol, q.tokenOut.symbol];

	if (q.operation !== "swap") {
		return {
			input: `${q.amountIn} ${from}`,
			output: `${q.amountOut} ${to}`,
			rate: `1 ${from} = 1 ${to}`,
			operation: q.operation,
			chain: q.chain.name,
		};
	}
	return {
		input: `${q.amountIn} ${from}`,
		output: `~${q.amountOut} ${to}`,
		rate: `1 ${from} ≈ ${q.rate} ${to}`,
		slippage: `${q.slippage}%`,
		router: q.router,
		chain: q.chain.name,
		// What a card draws, and what a model passes back to swap_tokens.
		quote: {
			fromToken: from,
			toToken: to,
			inputAmount: q.amountIn,
			outputAmount: q.amountOut,
			minReceived: q.minReceived,
			slippage: q.slippage,
			usdIn: q.usdIn,
			usdOut: q.usdOut,
			priceImpact: q.priceImpact,
			route: q.route,
			routerAddress: q.router,
			chain: q.chain.name,
		},
	};
}
