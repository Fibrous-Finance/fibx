import { getChainConfig } from "../../services/chain/constants.js";
import { findToken, getTokens, PRICE_MAX_AGE_MS } from "../../services/fibrous/tokens.js";
import { DEFAULT_SLIPPAGE } from "../../lib/config.js";
import { explainError } from "../../lib/explain-error.js";
import { handleGetAuthStatus } from "./auth.js";
import { handleGetPolicy } from "./policy.js";
import { handleGetQuote } from "./quote.js";
import { handleGetBalance } from "./wallet.js";

export interface OpenFibxArgs {
	chain: string;
	from?: string;
	to?: string;
	amount?: string;
	slippage?: number;
}

/**
 * One snapshot for the app: everything it draws itself from on first paint.
 *
 * Only the session and the policy are required. Balances and the quote are
 * attempted and, when they fail, reported as absent: the app must open on a bad
 * token symbol or a slow RPC, because opening is how the user fixes either.
 */
export async function handleOpenFibx({ chain, from, to, amount, slippage }: OpenFibxArgs) {
	const config = getChainConfig(chain);
	const [auth, policy, terms] = await Promise.all([
		handleGetAuthStatus({ chain }),
		handleGetPolicy(),
		resolveTerms({ chain, from, to, amount, slippage }),
	]);
	const [balances, quoted] = await Promise.all([
		auth.authenticated
			? handleGetBalance({ chain }).then(
					(result) => result.balances,
					() => null
				)
			: null,
		terms?.amount ? quote(terms, config.name) : { quote: null, quoteError: null },
	]);

	return {
		asOf: new Date().toISOString(),
		chain: config.name,
		native: { symbol: config.nativeSymbol, reserve: config.nativeReserve },
		auth,
		balances,
		policy,
		terms,
		...quoted,
	};
}

interface Terms {
	from: string;
	to: string;
	amount: string;
	slippage: number;
}

/**
 * The pair as the token list spells it, so "usdc" or an address finds its row
 * in the balances. One it does not have is passed on as written, for the quote
 * to explain. Whatever was not said is filled in as the app's empty form has it:
 * the native coin for USDC, or the other way round.
 */
async function resolveTerms(args: OpenFibxArgs): Promise<Terms | null> {
	const { amount = "", slippage = DEFAULT_SLIPPAGE } = args;
	if (!args.from && !args.to && !amount) return null;
	const chain = getChainConfig(args.chain);
	const tokens = await getTokens(chain).catch(() => []);
	const symbolOf = (token: string) => {
		try {
			return findToken(tokens, token)?.symbol ?? token;
		} catch {
			return token;
		}
	};
	const [from, to] = [args.from && symbolOf(args.from), args.to && symbolOf(args.to)];
	const other = (token: string | undefined) => (token === "USDC" ? chain.nativeSymbol : "USDC");
	return {
		from: from || (to === chain.nativeSymbol ? "USDC" : chain.nativeSymbol),
		to: to || other(from),
		amount,
		slippage,
	};
}

async function quote({ from, to, amount, slippage }: Terms, chain: string) {
	try {
		return {
			quote: await handleGetQuote({
				amount,
				from_token: from,
				to_token: to,
				chain,
				slippage,
			}),
			quoteError: null,
		};
	} catch (error) {
		return { quote: null, quoteError: explainError(error) };
	}
}

export async function handleListTokens({ chain }: { chain: string }) {
	const config = getChainConfig(chain);
	const tokens = [...(await getTokens(config, PRICE_MAX_AGE_MS))].sort((a, b) =>
		a.symbol.localeCompare(b.symbol)
	);
	return { chain: config.name, tokens };
}
