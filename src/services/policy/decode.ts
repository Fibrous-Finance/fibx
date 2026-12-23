import {
	decodeFunctionData,
	erc20Abi,
	isAddressEqual,
	type Abi,
	type Address,
	type Hex,
} from "viem";
import type { ChainConfig } from "../chain/constants.js";
import { WETH_ABI } from "../chain/erc20.js";
import { AAVE_V3_POOL } from "../defi/constants.js";
import { POOL_ABI } from "../defi/abi/aave.js";
import type { PolicyTransaction } from "./types.js";

/** The chain's coin, or a token's contract address. */
export type Asset = "native" | Address;

/**
 * What a transaction does with the wallet's money, read from its calldata.
 *
 * The envelope alone cannot tell: an ERC-20 transfer goes `to` the token with a
 * `value` of zero, so its amount and its recipient are only in the data. FibX
 * builds every transaction it signs, so each one is exactly one of these;
 * anything else is `unknown`, and is never signed.
 */
export type Movement =
	/** Leaves the wallet for `to`. */
	| { kind: "send"; asset: Asset; amount: bigint; to: Address }
	| { kind: "approve"; asset: Address; amount: bigint; spender: Address }
	| {
			kind: "swap";
			asset: Asset;
			amount: bigint;
			to: Address;
			expectedOut: bigint;
			minimumOut: bigint;
	  }
	/** Into Aave, credited to `to`. */
	| { kind: "supply" | "repay"; asset: Address; amount: bigint; to: Address }
	/** Out of Aave, into `to` (a borrow's debt is `to`'s as well). */
	| { kind: "withdraw" | "borrow"; asset: Address; amount: bigint; to: Address }
	/** The coin into its wrapped token, and back. `asset` is what is given up. */
	| { kind: "wrap" | "unwrap"; asset: Asset; amount: bigint }
	| { kind: "unknown" };

const UNKNOWN: Movement = { kind: "unknown" };

/** transferFrom is not in here: FibX never sends one, so one is `unknown`. */
const TOKEN_ABI = erc20Abi.filter(
	(item) => item.type === "function" && (item.name === "transfer" || item.name === "approve")
);

/** The call `data` makes, or null when `abi` does not know it. */
function decode<const TAbi extends Abi>(abi: TAbi, data: Hex) {
	try {
		return decodeFunctionData({ abi, data });
	} catch {
		return null;
	}
}

export function describeMovement(tx: PolicyTransaction, chain: ChainConfig): Movement {
	const { to, value } = tx;
	if (!to) return UNKNOWN;
	// viem compares selectors as text, and an approval spelled 0x095EA7B3 is
	// still an approval.
	const data = (tx.data ?? "0x").toLowerCase() as Hex;

	if (data === "0x") return { kind: "send", asset: "native", amount: value, to };

	if (isAddressEqual(to, chain.routerAddress)) return describeSwap(value, data, chain);

	if (isAddressEqual(to, chain.wrappedNativeAddress)) {
		const call = decode(WETH_ABI, data);
		if (call?.functionName === "deposit") {
			return { kind: "wrap", asset: "native", amount: value };
		}
		if (value === 0n && call?.functionName === "withdraw") {
			return { kind: "unwrap", asset: to, amount: call.args[0] };
		}
	}

	// Nothing below takes the native coin, so one that carries it is not what it
	// looks like.
	if (value !== 0n) return UNKNOWN;

	if (chain.name === "base" && isAddressEqual(to, AAVE_V3_POOL)) return describeAave(data);

	const call = decode(TOKEN_ABI, data);
	if (call?.functionName === "transfer") {
		return { kind: "send", asset: to, amount: call.args[1], to: call.args[0] };
	}
	if (call?.functionName === "approve") {
		return { kind: "approve", asset: to, amount: call.args[1], spender: call.args[0] };
	}
	return UNKNOWN;
}

function describeSwap(value: bigint, data: Hex, chain: ChainConfig): Movement {
	const call = decode(chain.routerAbi, data);
	if (call?.functionName !== "swap") return UNKNOWN;
	const [route] = call.args;
	// swap_type 0 sells the native coin: the route then names its wrapped token,
	// but what leaves the wallet is the transaction's value.
	const native = route.swap_type === 0;
	if (native ? value !== route.amount_in : value !== 0n) return UNKNOWN;
	return {
		kind: "swap",
		asset: native ? "native" : route.token_in,
		amount: route.amount_in,
		to: route.destination,
		expectedOut: route.amount_out,
		minimumOut: route.min_received,
	};
}

function describeAave(data: Hex): Movement {
	const call = decode(POOL_ABI, data);
	switch (call?.functionName) {
		case "supply":
		case "withdraw":
			return {
				kind: call.functionName,
				asset: call.args[0],
				amount: call.args[1],
				to: call.args[2],
			};
		case "repay":
			return { kind: "repay", asset: call.args[0], amount: call.args[1], to: call.args[3] };
		case "borrow":
			return { kind: "borrow", asset: call.args[0], amount: call.args[1], to: call.args[4] };
		default:
			return UNKNOWN;
	}
}

/**
 * What the wallet gives up, for the caps.
 *
 * Wrapping counts like any other exchange, although the money stays: with a
 * limit on ETH alone, everything above it would otherwise leave as WETH.
 */
export function outflow(movement: Movement): { asset: Asset; amount: bigint } | null {
	switch (movement.kind) {
		case "send":
		case "swap":
		case "supply":
		case "repay":
		case "wrap":
		case "unwrap":
			return { asset: movement.asset, amount: movement.amount };
		case "approve":
		case "withdraw":
		case "borrow":
		case "unknown":
			return null;
	}
}
