import { sameAmount } from "./amount.js";
import type { Operation, Terms } from "./types.js";

export type Hop = { protocol: number; displayName?: string; pool: string };

export type Quote = {
	fromToken: string;
	toToken: string;
	inputAmount: string;
	outputAmount: string;
	minReceived: string;
	slippage: number;
	/** Null where the route carried no usable price. Never 0, which would read as worthless. */
	usdIn: number | null;
	usdOut: number | null;
	priceImpact: number | null;
	route: Hop[];
	routerAddress: string;
	chain: string;
};

/**
 * What get_quote answers. A wrap or unwrap is one for one: it has no route and
 * no price impact, and so no `quote` of its own.
 */
export type QuoteResult =
	| {
			input: string;
			output: string;
			rate: string;
			chain: string;
			operation: Exclude<Operation, "swap">;
	  }
	| {
			input: string;
			output: string;
			rate: string;
			chain: string;
			slippage: string;
			router: string;
			quote: Quote;
	  };

export function hasRoute(result: QuoteResult): result is Extract<QuoteResult, { quote: Quote }> {
	return "quote" in result;
}

/** A price is good for this long. Past it, nothing is simulated or sent on it. */
export const QUOTE_MAX_AGE_MS = 30_000;

/** Also true for a time that could not be read: what cannot be dated is not current. */
export function isOld(at: number): boolean {
	return !(Date.now() - at < QUOTE_MAX_AGE_MS);
}

// ---------------------------------------------------------------- price impact

/** Percent. From here on a swap needs a click that names what it loses. */
const HIGH_IMPACT_PERCENT = 5;

/**
 * A price impact that can be acted on, or null when nobody knows it.
 *
 * It is derived from spot prices, and a quote worth well over what it costs is
 * not a gift: one of the prices is wrong. Drawing that in green would claim the
 * opposite of what is known.
 */
export function readImpact(impact: number | null | undefined): number | null {
	if (typeof impact !== "number" || !Number.isFinite(impact)) return null;
	return impact < -HIGH_IMPACT_PERCENT ? null : impact;
}

export function impactOf(result: QuoteResult): number | null {
	return hasRoute(result) ? readImpact(result.quote.priceImpact) : 0;
}

/** An impact worth stopping for: its size, or that it is not known. */
export type HighImpact = number | "unknown";

export function highImpact(impact: number | null): HighImpact | null {
	if (impact === null) return "unknown";
	return impact >= HIGH_IMPACT_PERCENT ? impact : null;
}

/** As swap_tokens takes it: rounded up, so that the number on screen passes. */
export function impactLimit(impact: HighImpact): number {
	return impact === "unknown" ? 100 : Math.min(100, Math.ceil(impact));
}

export function formatPercent(value: number): string {
	return `${value.toFixed(2)}%`;
}

export function impactSeverity(impact: number): "ok" | "warn" | "err" {
	if (impact >= HIGH_IMPACT_PERCENT) return "err";
	return impact >= 1 ? "warn" : "ok";
}

// ------------------------------------------------------------------ formatting

/** A dash where there is no price: "$0.00" under a real amount is a claim nothing supports. */
export function formatUsd(value: number | null | undefined): string {
	if (typeof value !== "number" || !Number.isFinite(value)) return "—";
	return `$${value.toLocaleString("en-US", {
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	})}`;
}

/**
 * An amount at reading length: six significant digits, no trailing zeros, never
 * an exponent. A balance arrives with eighteen decimals, which drawn whole
 * pushes the token button off the card.
 *
 * Display only. What reaches a tool call is the string that was typed or the
 * one the server returned.
 */
export function formatAmountShort(s: string, significant = 6): string {
	const n = Number(s);
	// Number("") is 0, and "0" where the server sent nothing is an invented balance.
	if (s.trim() === "" || !Number.isFinite(n)) return s;
	if (n === 0) return "0";
	const magnitude = Math.floor(Math.log10(Math.abs(n)));
	const decimals = Math.min(Math.max(0, significant - 1 - magnitude), 100);
	const fixed = n.toFixed(decimals);
	if (fixed.includes("e")) return s;
	return fixed.includes(".") ? fixed.replace(/0+$/, "").replace(/\.$/, "") : fixed;
}

export function routeLabel(hop: Hop): string {
	if (hop.displayName) return hop.displayName;
	return `${hop.pool.slice(0, 6)}…${hop.pool.slice(-4)}`;
}

// -------------------------------------------------------------------- slippage

/**
 * The widest slippage the form sends. The tool itself allows more, for a caller
 * that knows a pair is thin; a person typing into a box is one key away from 50.
 */
const MAX_SLIPPAGE_PERCENT = 5;
/** The server's own lower bound. */
const MIN_SLIPPAGE_PERCENT = 0.01;

/** Why this text is not a slippage to swap with, or null. Refused, never clamped. */
export function slippageProblem(raw: string): string | null {
	if (raw.includes(",")) return "Write the slippage with a dot: 0.5, not 0,5.";
	const slippage = Number(raw);
	if (!Number.isFinite(slippage) || slippage < MIN_SLIPPAGE_PERCENT) {
		return `Slippage is a number of percent, from ${MIN_SLIPPAGE_PERCENT} to ${MAX_SLIPPAGE_PERCENT}.`;
	}
	if (slippage > MAX_SLIPPAGE_PERCENT) {
		return `Slippage above ${MAX_SLIPPAGE_PERCENT}% is refused here: it is how far below the quote a swap may pay out. Enter ${MAX_SLIPPAGE_PERCENT} or less.`;
	}
	return null;
}

// ------------------------------------------------------------- quote and terms

/** "1 ETH" into its two halves. The server joins them with one space and no separators. */
export function splitAmountSymbol(s: string): { amount: string; symbol: string } {
	const i = s.indexOf(" ");
	if (i < 0) return { amount: s, symbol: "" };
	return { amount: s.slice(0, i), symbol: s.slice(i + 1) };
}

/** The trade a quote prices, whichever of its two shapes it came in. */
function tradeOf(result: QuoteResult) {
	if (hasRoute(result)) {
		const { inputAmount, fromToken, toToken, chain, slippage } = result.quote;
		return { amount: inputAmount, from: fromToken, to: toToken, chain, slippage };
	}
	const { amount, symbol: from } = splitAmountSymbol(result.input);
	const { symbol: to } = splitAmountSymbol(result.output);
	return { amount, from, to, chain: result.chain, slippage: undefined };
}

/** What a quote says will be paid and received, for a swap whose own answer never came. */
export function amountsOf(result: QuoteResult) {
	const { amount, from, to } = tradeOf(result);
	return {
		amountIn: amount,
		amountOut: hasRoute(result) ? result.quote.outputAmount : amount,
		tokenIn: from,
		tokenOut: to,
	};
}

export function operationOf(result: QuoteResult): Operation {
	return hasRoute(result) ? "swap" : result.operation;
}

/**
 * The arguments that carry out a quote, and nothing better or worse than it:
 * the server prices the swap again when it runs, and `min_received` is what
 * keeps that second price from being lower than the one on screen. `wallet` is
 * the one this card shows, and the server refuses to pay from any other.
 *
 * `max_price_impact` is only there once someone has accepted the impact by name.
 */
export function buildSwapArgs(
	result: QuoteResult,
	{
		wallet,
		simulate,
		acceptedImpact,
	}: { wallet: string; simulate: boolean; acceptedImpact: HighImpact | null }
): Record<string, unknown> {
	const { amount, from, to, chain, slippage } = tradeOf(result);
	return {
		amount,
		from_token: from,
		to_token: to,
		chain,
		wallet,
		...(slippage === undefined ? {} : { slippage }),
		...(hasRoute(result) ? { min_received: result.quote.minReceived } : {}),
		...(acceptedImpact === null ? {} : { max_price_impact: impactLimit(acceptedImpact) }),
		...(simulate ? { simulate: true } : {}),
	};
}

const ADDRESS = /^0x[0-9a-f]{40}$/i;

/**
 * Terms can name a token in lower case or by address, when the server could not
 * look it up at the time. A quote always answers with the listed symbol.
 */
function names(term: string, symbol: string): boolean {
	return ADDRESS.test(term) || term.toLowerCase() === symbol.toLowerCase();
}

/**
 * A quote decides what a swap receives, so it has to be for the terms on
 * screen. Request order rules out an old answer; this rules out a wrong one.
 */
export function quoteMatchesTerms(result: QuoteResult, terms: Terms, chain: string): boolean {
	const trade = tradeOf(result);
	return (
		trade.chain === chain &&
		result.chain === chain &&
		names(terms.from, trade.from) &&
		names(terms.to, trade.to) &&
		sameAmount(trade.amount, terms.amount) &&
		(trade.slippage === undefined || trade.slippage === terms.slippage)
	);
}

/** The terms with each token under its listed symbol, which is how balances are keyed. */
export function withListedSymbols(terms: Terms, result: QuoteResult): Terms {
	const { from, to } = tradeOf(result);
	return { ...terms, from, to };
}
