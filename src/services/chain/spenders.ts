import type { Address } from "viem";
import { AAVE_V3_POOL } from "../defi/constants.js";
import type { ChainConfig } from "./constants.js";

export interface Spender {
	name: string;
	address: Address;
}

/** The contracts FibX deals with, and the only ones it ever approves to spend a token. */
export function spendersOn(chain: ChainConfig): Spender[] {
	const router = { name: "Fibrous router", address: chain.routerAddress };
	return chain.name === "base"
		? [router, { name: "Aave V3 pool", address: AAVE_V3_POOL }]
		: [router];
}
