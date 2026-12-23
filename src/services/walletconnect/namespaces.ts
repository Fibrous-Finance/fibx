import { isAddress, type Address } from "viem";
import { CHAIN_NAMES, SUPPORTED_CHAINS } from "../chain/constants.js";

/**
 * All FibX ever asks a wallet to do, so all it asks to be allowed. A signature
 * can move money too (a permit), and the policy would not have seen it.
 */
export const SEND_TRANSACTION = "eth_sendTransaction";

const EVENTS = ["chainChanged", "accountsChanged"];

export function caip2(chainId: number): string {
	return `eip155:${chainId}`;
}

/**
 * Chains are proposed as OPTIONAL. A required namespace the wallet does not
 * recognise fails the entire pairing, and most wallets have neither Monad nor
 * HyperEVM configured — the user would be unable to connect at all rather than
 * connecting for Base and adding the others later.
 */
export function buildOptionalNamespaces(): {
	eip155: { chains: string[]; methods: string[]; events: string[] };
} {
	return {
		eip155: {
			chains: CHAIN_NAMES.map((name) => caip2(SUPPORTED_CHAINS[name].id)),
			methods: [SEND_TRANSACTION],
			events: [...EVENTS],
		},
	};
}

/**
 * The first EVM address a wallet shared. Its accounts look like
 * `eip155:8453:0xabc…` (CAIP-10), under `eip155` or, as the standard also has
 * it, under a key for each chain. What the wallet writes there is unchecked.
 */
export function firstAccountAddress(
	namespaces: Record<string, { accounts: string[] }>
): Address | null {
	for (const account of Object.values(namespaces).flatMap(({ accounts }) => accounts)) {
		const [namespace, , address = ""] = account.split(":");
		if (namespace === "eip155" && isAddress(address, { strict: false })) return address;
	}
	return null;
}
