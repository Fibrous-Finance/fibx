export enum ErrorCode {
	NOT_AUTHENTICATED = "NOT_AUTHENTICATED",
	SESSION_EXPIRED = "SESSION_EXPIRED",
	TOKEN_NOT_SUPPORTED = "TOKEN_NOT_SUPPORTED",
	TOKEN_AMBIGUOUS = "TOKEN_AMBIGUOUS",
	ROUTE_NOT_FOUND = "ROUTE_NOT_FOUND",
	ROUTE_REJECTED = "ROUTE_REJECTED",
	PRICE_MOVED = "PRICE_MOVED",
	PRICE_IMPACT = "PRICE_IMPACT",
	RPC_ERROR = "RPC_ERROR",
	INVALID_ADDRESS = "INVALID_ADDRESS",
	INVALID_AMOUNT = "INVALID_AMOUNT",
	INSUFFICIENT_FUNDS = "INSUFFICIENT_FUNDS",
	PRIVY_ERROR = "PRIVY_ERROR",
	FIBROUS_ERROR = "FIBROUS_ERROR",
	VALIDATION_ERROR = "VALIDATION_ERROR",
	UNSUPPORTED_CHAIN = "UNSUPPORTED_CHAIN",
	WALLET_ERROR = "WALLET_ERROR",
	WALLET_REJECTED = "WALLET_REJECTED",
	POLICY_BLOCKED = "POLICY_BLOCKED",
	CONFIRMATION_REQUIRED = "CONFIRMATION_REQUIRED",
	DECRYPTION_FAILED = "DECRYPTION_FAILED",
	HEALTH_FACTOR = "HEALTH_FACTOR",
	SIMULATION_FAILED = "SIMULATION_FAILED",
	CANCELLED = "CANCELLED",
	TX_NOT_FOUND = "TX_NOT_FOUND",
	TX_REPLACED = "TX_REPLACED",
	TX_REVERTED = "TX_REVERTED",
	TX_UNCONFIRMED = "TX_UNCONFIRMED",
	UNKNOWN_ERROR = "UNKNOWN_ERROR",
}

export class FibxError extends Error {
	public readonly code: ErrorCode;
	public readonly details?: Record<string, unknown>;

	constructor(
		code: ErrorCode,
		message: string,
		details?: Record<string, unknown>,
		options?: { cause?: unknown }
	) {
		super(message, options);
		this.name = "FibxError";
		this.code = code;
		this.details = details;
	}
}

/** Every error in a `cause` chain, outermost first. A cycle ends the walk instead of hanging it. */
export function causes(error: unknown): unknown[] {
	const seen = new Set<unknown>();
	for (let current = error; current != null && !seen.has(current);) {
		seen.add(current);
		current = typeof current === "object" && "cause" in current ? current.cause : undefined;
	}
	return [...seen];
}

/**
 * The FibxError in an error's `cause` chain, if there is one.
 *
 * It is rarely the outermost error: the signing policy and the WalletConnect
 * provider throw from inside viem, which rethrows its own error with ours as
 * the cause. Reading only the outermost one reports a refusal as an unknown
 * failure with no reason.
 */
export function findFibxError(error: unknown): FibxError | null {
	return causes(error).find((e): e is FibxError => e instanceof FibxError) ?? null;
}
