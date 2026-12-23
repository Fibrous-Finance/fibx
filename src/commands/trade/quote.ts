import chalk from "chalk";
import { getQuote, type Quote } from "../../services/trade/quote.js";
import { MINT } from "../../lib/brand.js";
import { runCommand } from "../../lib/cli-helpers.js";
import { DEFAULT_SLIPPAGE } from "../../lib/config.js";
import { formatPercent, outputResult, type GlobalOptions } from "../../lib/format.js";

export interface QuoteOptions extends GlobalOptions {
	slippage: number;
}

export async function quoteCommand(
	amount: string,
	from: string,
	to: string,
	opts: QuoteOptions
): Promise<void> {
	await runCommand(
		{ doing: "Finding the best route...", done: "Quote ready", failed: "Quote failed" },
		() => getQuote({ amount, from, to, chain: opts.chain, slippage: opts.slippage }),
		(quote) => {
			outputResult(describe(quote), opts);
			if (opts.json) return;
			console.log(`\n  ${chalk.dim("→ To execute:")} ${tradeFor(quote, from, to)}\n`);
		},
		opts
	);
}

function describe(quote: Quote): Record<string, unknown> {
	const { operation, chain, amountIn, amountOut, rate } = quote;
	const [from, to] = [quote.tokenIn.symbol, quote.tokenOut.symbol];
	if (operation !== "swap") {
		return {
			input: `${amountIn} ${from}`,
			output: `${amountOut} ${to}`,
			rate: `1 ${from} = 1 ${to}`,
			operation: `${operation === "wrap" ? "Wrap" : "Unwrap"} (direct contract call)`,
			chain: chain.name,
		};
	}
	return {
		input: `${amountIn} ${from}`,
		output: `~${amountOut} ${to}`,
		rate: `1 ${from} ≈ ${rate} ${to}`,
		minReceived: `${quote.minReceived} ${to}`,
		priceImpact: formatPercent(quote.priceImpact),
		slippage: `${quote.slippage}%`,
		router: quote.router,
		chain: chain.name,
	};
}

/** One word to a shell. A token's name can hold a `$` or a `;`, and this gets pasted. */
const shellWord = (text: string) =>
	/^[\w.-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;

/**
 * The command that executes a quote. It has this quote's slippage and floor, so
 * what is executed is what was read, and the tokens as they were asked for: two
 * can share a symbol, and then only the address says which.
 */
function tradeFor(
	{ operation, chain, amountIn, slippage, minReceived }: Quote,
	from: string,
	to: string
): string {
	const parts = ["fibx trade", amountIn, shellWord(from), shellWord(to)];
	if (chain.name !== "base") parts.push(`--chain ${chain.name}`);
	if (operation === "swap") {
		if (slippage !== DEFAULT_SLIPPAGE) parts.push(`--slippage ${slippage}`);
		parts.push(`--min-received ${minReceived}`);
	}
	return chalk.hex(MINT)(parts.join(" "));
}
