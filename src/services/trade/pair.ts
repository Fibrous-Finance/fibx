import { getChainConfig, type ChainConfig } from "../chain/constants.js";
import { getTokens, PRICE_MAX_AGE_MS, resolveToken, type Token } from "../fibrous/tokens.js";
import type { RouteAndCallDataResponse } from "../fibrous/route.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { parseAmount } from "../../lib/parseAmount.js";
import { validateAmount } from "../../lib/validation.js";

export type SwapOperation = "wrap" | "unwrap" | "swap";

export interface Pair {
	operation: SwapOperation;
	chain: ChainConfig;
	tokenIn: Token;
	tokenOut: Token;
	/** As the caller wrote it. */
	amountIn: string;
	/** The same in base units. */
	amount: bigint;
}

/** What a caller asked to trade, resolved to two different tokens and an exact amount. */
export async function resolvePair(
	request: { amount: string; from: string; to: string; chain: string },
	resolve: typeof resolveToken = resolveToken
): Promise<Pair> {
	validateAmount(request.amount);
	const chain = getChainConfig(request.chain);
	const [tokenIn, tokenOut] = await Promise.all([
		resolve(request.from, chain),
		resolve(request.to, chain),
	]);

	const is = (token: Token, address: string) =>
		token.address.toLowerCase() === address.toLowerCase();
	if (is(tokenIn, tokenOut.address)) {
		throw new FibxError(
			ErrorCode.VALIDATION_ERROR,
			"Source and destination tokens cannot be the same."
		);
	}

	// Wrap and unwrap go straight to the wrapped-native contract; the router
	// would only add a hop.
	const operation: SwapOperation =
		is(tokenIn, chain.nativeTokenAddress) && is(tokenOut, chain.wrappedNativeAddress)
			? "wrap"
			: is(tokenIn, chain.wrappedNativeAddress) && is(tokenOut, chain.nativeTokenAddress)
				? "unwrap"
				: "swap";

	return {
		operation,
		chain,
		tokenIn,
		tokenOut,
		amountIn: request.amount,
		amount: parseAmount(request.amount, tokenIn.decimals),
	};
}

export interface Valuation {
	/** Null where no usable price is known. Never zero: "$0.00" under a real amount is a claim. */
	usdIn: number | null;
	usdOut: number | null;
	/** Percent of the value lost between the two sides, or null when either is unknown. */
	priceImpact: number | null;
}

/**
 * A price that can be multiplied by. Zero counts as missing: a token genuinely
 * worth nothing cannot be told apart here from one nobody priced, and guessing
 * in that direction once drew a green "0.00%" on a swap nothing was known about.
 */
function usable(price: number | string | null | undefined): number | null {
	const value = Number(price ?? Number.NaN);
	return Number.isFinite(value) && value > 0 ? value : null;
}

function valueAt(
	pair: Pair,
	amountOut: string,
	priceIn: number | null,
	priceOut: number | null
): Valuation {
	const usdIn = priceIn === null ? null : Number(pair.amountIn) * priceIn;
	const usdOut = priceOut === null ? null : Number(amountOut) * priceOut;
	return {
		usdIn,
		usdOut,
		priceImpact:
			usdIn !== null && usdOut !== null && usdIn > 0
				? ((usdIn - usdOut) / usdIn) * 100
				: null,
	};
}

/**
 * What a route is worth, at spot prices.
 *
 * The route response carries prices of its own, and a response that quotes a bad
 * output could carry prices that make it look good. So they can only count
 * against it: the token list, served by another host, is asked too, the worse of
 * the two answers stands, and without the list's there is none.
 */
export async function valueRoute(
	pair: Pair,
	amountOut: string,
	route: RouteAndCallDataResponse["route"]
): Promise<Valuation> {
	const fromRoute = valueAt(
		pair,
		amountOut,
		usable(route.inputToken.price),
		usable(route.outputToken.price)
	);

	const priceOf = new Map<string, string | undefined>();
	try {
		for (const token of await getTokens(pair.chain, PRICE_MAX_AGE_MS)) {
			priceOf.set(token.address.toLowerCase(), token.price);
		}
	} catch {
		// The pair resolved, so the list is known; only fresh prices are not.
	}
	const fromList = valueAt(
		pair,
		amountOut,
		usable(priceOf.get(pair.tokenIn.address.toLowerCase())),
		usable(priceOf.get(pair.tokenOut.address.toLowerCase()))
	);

	if (fromList.priceImpact === null) return { ...fromRoute, priceImpact: null };
	const worse =
		fromRoute.priceImpact !== null && fromRoute.priceImpact > fromList.priceImpact
			? fromRoute
			: fromList;
	// The larger of the two, or a route could call any amount dust.
	return { ...worse, usdIn: Math.max(fromRoute.usdIn ?? 0, fromList.usdIn ?? 0) };
}

/** Percent. Past this a swap needs the caller to say, in so many words, that it is wanted. */
export const DEFAULT_MAX_PRICE_IMPACT = 15;

/** Below this, rounding and fees dominate, and there is nothing worth protecting. */
const DUST_USD = 1;

/**
 * Refuses a swap that gives away too much of its value.
 *
 * Slippage does not cover this: it bounds the drift from the quote, and a thin
 * pool's quote is bad to begin with. An unknown impact is treated as too much,
 * since it is the same as not having looked.
 */
export function assertAcceptableImpact(
	pair: Pair,
	amountOut: string,
	{ usdIn, priceImpact }: Valuation,
	limit: number = DEFAULT_MAX_PRICE_IMPACT
): void {
	if (limit >= 100) return;
	const accept = `To accept it anyway, set the maximum price impact to ${priceImpact === null ? 100 : Math.ceil(priceImpact)}.`;
	if (priceImpact === null) {
		throw new FibxError(
			ErrorCode.PRICE_IMPACT,
			`FibX has no price for ${pair.tokenIn.symbol} or ${pair.tokenOut.symbol}, so it cannot tell what this swap would cost you. ${accept}`,
			{ priceImpact: null }
		);
	}
	if (usdIn !== null && usdIn < DUST_USD) return;
	if (priceImpact <= limit) return;
	throw new FibxError(
		ErrorCode.PRICE_IMPACT,
		`This swap loses ${priceImpact.toFixed(1)}% of its value: ${pair.amountIn} ${pair.tokenIn.symbol} for ${amountOut} ${pair.tokenOut.symbol}. ` +
			`The limit is ${limit}%. Try a smaller amount. ${accept}`,
		{ priceImpact }
	);
}
