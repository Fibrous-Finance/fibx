import { decodeErrorResult, isHex, type Abi, type Hex } from "viem";
import { causes, ErrorCode, FibxError } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import { POOL_ABI } from "../defi/abi/aave.js";
import type { ChainConfig } from "./constants.js";

type Explanation = { code: ErrorCode; message: string };
const failed = (message: string): Explanation => ({ code: ErrorCode.SIMULATION_FAILED, message });

/** The custom errors people actually meet, in words. Any other is reported by its name. */
const BY_ERROR_NAME: Record<string, Explanation> = {
	// Fibrous router
	MinReceivedAmountNotReached: {
		code: ErrorCode.PRICE_MOVED,
		message: "The price moved past the slippage limit. Get a new quote.",
	},
	EnforcedPause: failed("The Fibrous router is paused."),
	SwapFailed: failed(
		"A pool on the route turned the swap down. Get a new quote, or try another amount."
	),
	// Aave V3
	LtvValidationFailed: failed("There is no collateral to borrow against."),
	CollateralCannotCoverNewBorrow: failed("The collateral does not cover this borrow."),
	HealthFactorLowerThanLiquidationThreshold: {
		code: ErrorCode.HEALTH_FACTOR,
		message: "This would take the health factor below 1, where the position is liquidated.",
	},
	NotEnoughAvailableUserBalance: {
		code: ErrorCode.INSUFFICIENT_FUNDS,
		message: "That is more than is supplied to Aave.",
	},
	NoDebtOfSelectedType: failed("There is no debt in this asset."),
	InvalidAmount: failed("Aave does not accept this amount."),
	ReserveInactive: failed("Aave has retired this market."),
	ReserveFrozen: failed("Aave has frozen this market: it takes no new supply or borrow."),
	ReservePaused: failed("Aave has paused this market."),
	SupplyCapExceeded: failed("This market is at its supply cap."),
	BorrowCapExceeded: failed("This market is at its borrow cap."),
	BorrowingNotEnabled: failed("This asset cannot be borrowed."),
	NotBorrowableInEMode: failed("This asset cannot be borrowed in the current eMode."),
};

/** The revert data a node returned, wherever in the chain viem put it. */
function revertData(error: unknown): Hex | undefined {
	for (const cause of causes(error)) {
		if (typeof cause !== "object" || cause === null || !("data" in cause)) continue;
		if (isHex(cause.data) && cause.data.length >= 10) return cause.data;
	}
	return undefined;
}

/**
 * Why a transaction would fail, from the error its simulation threw.
 *
 * Contracts revert with a four-byte selector; without the ABI that defines it
 * the best anyone can say is "execution reverted".
 */
export function simulationError(error: unknown, chain: ChainConfig): FibxError {
	const data = revertData(error);
	if (data) {
		const abi: Abi = [...chain.routerAbi, ...POOL_ABI].filter((item) => item.type === "error");
		try {
			const { errorName } = decodeErrorResult({ abi, data });
			if (errorName !== "Error" && errorName !== "Panic") {
				const known = BY_ERROR_NAME[errorName];
				return new FibxError(
					known?.code ?? ErrorCode.SIMULATION_FAILED,
					known?.message ?? `The transaction would revert: ${errorName}.`,
					{ revert: errorName },
					{ cause: error }
				);
			}
		} catch {
			// A selector neither contract defines: explainError has the rest.
		}
	}
	const { code, message, details } = explainError(error);
	return new FibxError(code, message, details, { cause: error });
}
