import type { NativeCoin, Terms } from "./types.js";

/**
 * The chains the header offers. The snapshot describes only the one it was
 * opened on, and src/services/chain/constants.ts would bring viem along, so
 * this repeats it; chains.test.ts fails when the two differ.
 */
export const CHAINS: Record<string, { label: string; native: NativeCoin }> = {
	base: { label: "Base", native: { symbol: "ETH", reserve: "0.0001" } },
	hyperevm: { label: "HyperEVM", native: { symbol: "HYPE", reserve: "0.005" } },
	monad: { label: "Monad", native: { symbol: "MON", reserve: "1" } },
};

/** What an empty form starts from. */
export function defaultTerms(chain: string): Terms {
	return { from: CHAINS[chain]?.native.symbol ?? "ETH", to: "USDC", amount: "", slippage: 0.5 };
}
