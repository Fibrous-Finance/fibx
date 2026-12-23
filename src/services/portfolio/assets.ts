/**
 * Pure portfolio aggregation — no RPC, no session. Takes already-fetched
 * balances and turns them into priced, sorted assets.
 */

export interface Asset {
	symbol: string;
	balance: string;
	/** USD. Null when nobody has a current price: zero would say it is worthless. */
	price: number | null;
	usdValue: number | null;
}

interface PricedToken {
	address: string;
	symbol: string;
	price?: string;
}

interface TokenBalance {
	token: { address: string };
	/** In whole tokens, e.g. "1.25". */
	balance: string;
}

interface Chain {
	nativeSymbol: string;
	nativeTokenAddress: string;
	wrappedNativeAddress: string;
}

/**
 * Build the asset list for one chain, most valuable first and unpriced last.
 *
 * Fibrous reports the native coin as a zero-address token. That row is skipped,
 * because the native balance comes from the chain itself and counting both would
 * double it.
 *
 * Wrapped native (WETH/WHYPE/WMON) is deliberately NOT skipped: it is a real,
 * separately-held ERC-20 and excluding it understates net worth.
 */
export function buildChainAssets(
	nativeBalance: string,
	tokenBalances: readonly TokenBalance[],
	tokens: readonly PricedToken[],
	chain: Chain
): Asset[] {
	const listed = new Map(tokens.map((token) => [token.address.toLowerCase(), token]));
	const priceOf = (address: string): number | null => {
		const price = listed.get(address.toLowerCase())?.price;
		return price === undefined ? null : Number(price);
	};
	const value = (symbol: string, balance: string, price: number | null): Asset[] =>
		Number(balance) > 0
			? [
					{
						symbol,
						balance,
						price,
						usdValue: price === null ? null : Number(balance) * price,
					},
				]
			: [];

	// The coin and its wrapped token trade at the same price, and lists carry one,
	// the other or both.
	const nativePrice = priceOf(chain.nativeTokenAddress) ?? priceOf(chain.wrappedNativeAddress);
	const placeholder = chain.nativeTokenAddress.toLowerCase();
	const assets = [
		...value(chain.nativeSymbol, nativeBalance, nativePrice),
		...tokenBalances.flatMap(({ token: { address }, balance }) => {
			if (address.toLowerCase() === placeholder) return [];
			const symbol = listed.get(address.toLowerCase())?.symbol ?? address.slice(0, 10);
			return value(symbol, balance, priceOf(address));
		}),
	];
	return assets.sort((a, b) => (b.usdValue ?? -1) - (a.usdValue ?? -1));
}

/** What the priced ones add up to. */
export function sumUsd(assets: readonly Asset[]): number {
	return assets.reduce((sum, { usdValue }) => sum + (usdValue ?? 0), 0);
}
