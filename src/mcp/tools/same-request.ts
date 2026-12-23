import { getChainConfig } from "../../services/chain/constants.js";
import { findToken, getTokens } from "../../services/fibrous/tokens.js";

/**
 * A token and an amount as what they are, whatever way they were written. A
 * model that repeats a call may spell it anew: 0.5 for 0.50, an address for USDC,
 * "ETH" where it had left the token out.
 */
export async function tokenKey(token: string | undefined, chain: string): Promise<string> {
	const config = getChainConfig(chain);
	const { nativeSymbol, nativeTokenAddress } = config;
	if (token === undefined || token.trim().toUpperCase() === nativeSymbol) {
		return nativeTokenAddress;
	}
	// Without the list this fails, and the call with it: as "USDC" it would pass
	// for a different one as soon as the list is back.
	const tokens = await getTokens(config);
	try {
		return findToken(tokens, token)?.address ?? token;
	} catch {
		// Ambiguous. The call itself will say so.
		return token;
	}
}

export function amountKey(amount: string): string {
	const [, whole = "", fraction = ""] = /^0*(\d*)\.?(\d*?)0*$/.exec(amount.trim()) ?? [];
	if (whole === "" && fraction === "") return amount;
	return `${whole || "0"}.${fraction}`;
}
