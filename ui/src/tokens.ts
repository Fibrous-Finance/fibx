import type { TokenInfo } from "./types.js";

/**
 * Pinned at the top of the picker, per chain. A wish list: a symbol Fibrous
 * does not serve there is skipped, not invented.
 */
const POPULAR: Record<string, readonly string[]> = {
	base: ["ETH", "WETH", "USDC", "cbBTC", "DAI", "USDbC"],
	hyperevm: ["HYPE", "WHYPE", "USDC", "USDT0", "UBTC", "UETH"],
	monad: ["MON", "WMON", "USDC", "USDT0", "WETH", "WBTC"],
};

/** As typed on a keyboard: USD₮0 is USDT0. The server reads symbols the same way. */
const typed = (s: string) => s.toLowerCase().replaceAll("₮", "t");

export function orderTokens(list: readonly TokenInfo[], chain: string): TokenInfo[] {
	const pinned = (POPULAR[chain] ?? [])
		.map((symbol) => list.find((t) => typed(t.symbol) === typed(symbol)))
		.filter((t) => t !== undefined);
	const rest = list
		.filter((t) => !pinned.includes(t))
		.sort((a, b) => a.symbol.localeCompare(b.symbol));
	return [...pinned, ...rest];
}

/** Client-side; a few hundred tokens is not a search problem. */
export function filterTokens(list: readonly TokenInfo[], query: string): TokenInfo[] {
	const q = typed(query.trim());
	if (!q) return [...list];
	const score = (t: TokenInfo): number => {
		const s = typed(t.symbol);
		const n = typed(t.name);
		if (s === q) return 0;
		if (s.startsWith(q)) return 1;
		if (n.startsWith(q)) return 2;
		if (s.includes(q) || n.includes(q)) return 3;
		return -1;
	};
	return list
		.map((t) => ({ t, k: score(t) }))
		.filter((x) => x.k >= 0)
		.sort((a, b) => a.k - b.k || a.t.symbol.localeCompare(b.t.symbol))
		.map((x) => x.t);
}
