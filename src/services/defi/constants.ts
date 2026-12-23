import type { Address } from "viem";
import type { Token } from "../fibrous/tokens.js";

/**
 * Where Aave publishes its current oracle and data provider for Base. Those two
 * are asked for, not pinned: they only answer reads, and Aave has replaced the
 * data provider four times since 2023.
 * https://github.com/bgd-labs/aave-address-book
 */
export const AAVE_V3_POOL_ADDRESSES_PROVIDER: Address =
	"0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D";

/**
 * Pinned rather than asked for. This address is the spender of every Aave
 * approval, and `getPool()` is the RPC's word: a hostile endpoint could name
 * itself and be approved. The pool is a proxy, so an Aave upgrade keeps it.
 * Matches getPool() on two unrelated endpoints and bgd-labs/aave-address-book
 * on 2026-12-23.
 */
export const AAVE_V3_POOL: Address = "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5";

/**
 * The markets that are not on Fibrous's list, where only the RPC would say what
 * "GHO" is. One that Aave adds later is missing here, and is taken as the RPC
 * has it. From the address book above on 2026-12-23, and the same on chain.
 */
export const MARKETS_FIBROUS_LACKS: readonly Pick<Token, "symbol" | "address" | "decimals">[] = [
	{ symbol: "GHO", address: "0x6Bb7a212910682DCFdbd5BCBb3e28FB4E8da10Ee", decimals: 18 },
	{ symbol: "EURC", address: "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42", decimals: 6 },
	{ symbol: "LBTC", address: "0xecAc9C5F704e954931349Da37F60E39f515c11c1", decimals: 8 },
	{ symbol: "wrsETH", address: "0xEDfa23602D0EC14714057867A78d01e94176BEA0", decimals: 18 },
	{ symbol: "syrupUSDC", address: "0x660975730059246A68521a3e2FBD4740173100f5", decimals: 6 },
];

/** A borrow or withdrawal that ends under this comes with a warning. */
export const HEALTH_FACTOR_WARNING_THRESHOLD = 1.5;
/**
 * One that ends under this is refused unless the caller accepts the risk. Aave
 * itself stops only at 1.0, where the position is already being liquidated.
 */
export const HEALTH_FACTOR_CRITICAL_THRESHOLD = 1.1;
