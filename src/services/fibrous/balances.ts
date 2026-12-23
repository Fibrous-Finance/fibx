import type { Address } from "viem";
import { z } from "zod";
import type { ChainConfig } from "../chain/constants.js";
import { getPublicClient } from "../chain/rpc.js";
import { FIBROUS_GRAPH_URL } from "../../lib/config.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { fetchJson } from "../../lib/fetch.js";
import { formatAmount } from "../../lib/parseAmount.js";
import { addressField, getTokens, type Token } from "./tokens.js";

/**
 * Both fields are shown as they came: a token the list does not name goes by its
 * address. Any text in there would reach the terminal and the model.
 */
const balancesSchema = z.array(
	z.object({
		token: z.object({ address: addressField }),
		/** In whole tokens, not base units. */
		balance: z.string().regex(/^\d+(?:\.\d+)?$/),
	})
);

export type BalanceResponse = z.infer<typeof balancesSchema>[number];

export async function getBalances(
	tokens: readonly { address: string; decimals: number }[],
	walletAddress: string,
	chain: ChainConfig
): Promise<BalanceResponse[]> {
	try {
		const body = await fetchJson(`${FIBROUS_GRAPH_URL}/${chain.fibrousNetwork}/balances`, {
			body: {
				tokenAddresses: tokens.map((t) => ({ address: t.address, decimal: t.decimals })),
				walletAddress,
			},
		});
		return balancesSchema.parse(body);
	} catch (error) {
		throw new FibxError(
			ErrorCode.FIBROUS_ERROR,
			`Failed to fetch balances on ${chain.name}: ${error instanceof z.ZodError ? "unexpected response" : error instanceof Error ? error.message : String(error)}`,
			undefined,
			{ cause: error }
		);
	}
}

/**
 * What a wallet holds on one chain, by symbol: the native coin first and always,
 * then every listed token it has any of. One without a symbol of its own is
 * under its address.
 *
 * Fibrous reports the native coin as a zero-address token too, so that row is
 * dropped in favour of the chain's own answer. Wrapped native (WETH, WHYPE,
 * WMON) is not a duplicate of it: it is a separate token.
 */
export async function getWalletBalances(
	wallet: Address,
	chain: ChainConfig
): Promise<Record<string, string>> {
	const tokens = await getTokens(chain);
	const [native, held] = await Promise.all([
		getPublicClient(chain).getBalance({ address: wallet }),
		getBalances(tokens, wallet, chain),
	]);

	const balances: Record<string, string> = { [chain.nativeSymbol]: formatAmount(native, 18) };
	for (const { token, balance } of held) {
		const address = token.address.toLowerCase();
		if (address === chain.nativeTokenAddress || !(Number(balance) > 0)) continue;
		balances[nameOf(address, tokens)] = balance;
	}
	return balances;
}

/** A symbol that several tokens share names none of them, so those go by address. */
function nameOf(address: string, tokens: readonly Token[]): string {
	const symbol = tokens.find((t) => t.address.toLowerCase() === address)?.symbol;
	if (!symbol) return address;
	return tokens.filter((t) => t.symbol === symbol).length === 1 ? symbol : address;
}
