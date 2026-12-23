import { maxUint256 } from "viem";
import { formatAmount } from "../../lib/parseAmount.js";
import { explorerTxUrl, getChainConfig, isChainName, type ChainName } from "../chain/constants.js";
import { getTokens, type Token } from "../fibrous/tokens.js";
import { readActivity } from "./log.js";

export interface HistoryItem {
	/** When it was signed, ISO 8601. */
	at: string;
	chain: string;
	/** "send", "approve", "swap", "supply", "repay", "withdraw", "borrow", "wrap", "unwrap". */
	action: string;
	amount?: string;
	/** A symbol, or the token's address when the list does not have it. */
	token?: string;
	recipient?: string;
	/** Absent when the run ended before the wallet or the network answered. */
	txHash?: string;
	explorer?: string;
}

/**
 * What this machine signed, newest first. Whether each one landed is for the
 * chain to say: `fibx tx-status <hash>`.
 */
export async function getHistory(limit: number, chain?: ChainName): Promise<HistoryItem[]> {
	const entries = readActivity()
		.filter((entry) => chain === undefined || entry.chain === chain)
		.reverse()
		.slice(0, limit);

	const chains = [...new Set(entries.map((entry) => entry.chain))].filter(isChainName);
	const tokens = new Map<string, Token[]>(
		await Promise.all(
			// Symbols are for reading. Without the list the addresses still say it.
			chains.map(
				async (name) =>
					[name, await getTokens(getChainConfig(name)).catch(() => [])] as const
			)
		)
	);

	return entries.map((entry) => {
		const config = isChainName(entry.chain) ? getChainConfig(entry.chain) : undefined;
		const address = entry.asset === "native" ? config?.nativeTokenAddress : entry.asset;
		const token = tokens
			.get(entry.chain)
			?.find((t) => t.address.toLowerCase() === address?.toLowerCase());
		const units = entry.amount === undefined ? undefined : BigInt(entry.amount);
		return {
			at: entry.at,
			chain: entry.chain,
			action: entry.kind,
			...(units === undefined ? {} : { amount: amountOf(units, entry.kind, token) }),
			...(entry.asset === undefined ? {} : { token: token?.symbol ?? entry.asset }),
			...(entry.recipient === undefined ? {} : { recipient: entry.recipient }),
			...(entry.hash === undefined ? {} : { txHash: entry.hash }),
			...(entry.hash === undefined || !config
				? {}
				: { explorer: explorerTxUrl(config, entry.hash) }),
		};
	});
}

/** The largest uint256 is "no limit" in an approval, and "all of it" to Aave. */
function amountOf(units: bigint, action: string, token: Token | undefined): string {
	if (units === maxUint256) return action === "approve" ? "unlimited" : "all";
	return token ? formatAmount(units, token.decimals) : `${units} base units`;
}
