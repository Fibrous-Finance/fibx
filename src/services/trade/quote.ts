import type { Address } from "viem";
import type { ChainConfig } from "../chain/constants.js";
import { getProtocolNames } from "../fibrous/protocols.js";
import { getRouteAndCallData } from "../fibrous/route.js";
import type { Token } from "../fibrous/tokens.js";
import { DEFAULT_SLIPPAGE } from "../../lib/config.js";
import { formatAmount } from "../../lib/parseAmount.js";
import { validateSlippage } from "../../lib/validation.js";
import { resolvePair, valueRoute, type SwapOperation, type Valuation } from "./pair.js";

/** Any address: the route API needs one, and it does not change the route. */
const NOBODY: Address = "0x0000000000000000000000000000000000000001";

export interface QuoteRequest {
	amount: string;
	from: string;
	to: string;
	chain: string;
	slippage?: number;
}

export interface Hop {
	protocol: number;
	/** Absent when Fibrous has no name for the protocol id. */
	displayName?: string;
	pool: string;
}

export interface Quote extends Valuation {
	operation: SwapOperation;
	chain: ChainConfig;
	tokenIn: Token;
	tokenOut: Token;
	amountIn: string;
	amountOut: string;
	minReceived: string;
	slippage: number;
	/** How much of tokenOut one tokenIn buys, at six significant digits. */
	rate: string;
	route: Hop[];
	router: Address;
}

/** The price of a swap. Needs no wallet and signs nothing. */
export async function getQuote(request: QuoteRequest): Promise<Quote> {
	const slippage = validateSlippage(request.slippage ?? DEFAULT_SLIPPAGE);
	const pair = await resolvePair(request);
	const { operation, chain, tokenIn, tokenOut, amountIn } = pair;
	const common = { operation, chain, tokenIn, tokenOut, amountIn, slippage };

	if (operation !== "swap") {
		return {
			...common,
			amountOut: amountIn,
			minReceived: amountIn,
			rate: "1",
			route: [],
			router: chain.wrappedNativeAddress,
			usdIn: null,
			usdOut: null,
			priceImpact: 0,
		};
	}

	const [{ route, calldata }, protocolNames] = await Promise.all([
		getRouteAndCallData(
			{
				amount: pair.amount.toString(),
				tokenInAddress: tokenIn.address,
				tokenOutAddress: tokenOut.address,
				slippage,
				destination: NOBODY,
			},
			chain
		),
		getProtocolNames(chain),
	]);

	const amountOut = formatAmount(BigInt(route.outputAmount), tokenOut.decimals);
	return {
		...common,
		amountOut,
		minReceived: formatAmount(BigInt(calldata.route.min_received), tokenOut.decimals),
		rate: significant(Number(amountOut) / Number(amountIn)),
		route: calldata.swap_parameters.map((hop) => {
			const protocol = Number(hop.protocol_id);
			const displayName = protocolNames.get(protocol);
			return { protocol, ...(displayName ? { displayName } : {}), pool: hop.pool_address };
		}),
		router: chain.routerAddress,
		...(await valueRoute(pair, amountOut, route)),
	};
}

/** Fixed decimals print a BTC rate as 0.0000; an exponent stops reading as a price. */
function significant(value: number, digits = 6): string {
	if (!(value > 0) || !Number.isFinite(value)) return "0";
	const decimals = Math.min(100, Math.max(0, digits - 1 - Math.floor(Math.log10(value))));
	const fixed = value.toFixed(decimals);
	return fixed.includes(".") ? fixed.replace(/\.?0+$/, "") : fixed;
}
