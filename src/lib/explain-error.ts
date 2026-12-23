import { causes, ErrorCode, findFibxError } from "./errors.js";
import { plainText, redactUrls } from "./text.js";

/** An error as both surfaces report it: a stable code, a sentence, and any typed details. */
export interface ErrorReport {
	code: ErrorCode;
	message: string;
	details?: Record<string, unknown>;
}

type Known = { code: ErrorCode; message: string };

const RPC_DOWN: Known = {
	code: ErrorCode.RPC_ERROR,
	message: "The chain's RPC did not answer. Check the connection, or set another endpoint.",
};

const TOO_LITTLE_NATIVE: Known = {
	code: ErrorCode.INSUFFICIENT_FUNDS,
	message: "The native balance does not cover the amount plus the network fee.",
};

/**
 * viem's errors by class name, most specific first. The name is the only stable
 * key: a message carries the request body, and matching /502/ or /429/ against
 * one misread the digits of a contract call's data as an HTTP status in two
 * errors out of three — which told callers to retry a transaction that reverts.
 */
const BY_NAME: readonly [name: string, known: Known][] = [
	[
		"UserRejectedRequestError",
		{ code: ErrorCode.WALLET_REJECTED, message: "Rejected in the wallet. Nothing was sent." },
	],
	["InsufficientFundsError", TOO_LITTLE_NATIVE],
	[
		"NonceTooLowError",
		{
			code: ErrorCode.WALLET_ERROR,
			message: "Another transaction from this wallet went first. Check it, then retry.",
		},
	],
	[
		"FeeCapTooLowError",
		{
			code: ErrorCode.WALLET_ERROR,
			message: "The network fee rose above what this transaction offered. Retry.",
		},
	],
	[
		"TransactionReceiptNotFoundError",
		{
			code: ErrorCode.TX_NOT_FOUND,
			message: "No receipt yet: the transaction is pending, or was sent on another chain.",
		},
	],
	[
		"TransactionNotFoundError",
		{
			code: ErrorCode.TX_NOT_FOUND,
			message: "No such transaction on this chain. Check the hash and the chain.",
		},
	],
	["TimeoutError", RPC_DOWN],
	// Ctrl-C at a question.
	["ExitPromptError", { code: ErrorCode.CANCELLED, message: "Cancelled. Nothing changed." }],
	[
		"InvalidAddressError",
		{
			code: ErrorCode.INVALID_ADDRESS,
			message: "Not a valid address. If it has mixed case, its checksum does not match.",
		},
	],
];

/** Revert reasons people meet often enough to deserve better words than the contract's own. */
const BY_REASON: readonly [reason: RegExp, known: Known][] = [
	// The node's own, from before the contract ran: not about a token's allowance.
	// Every chain here takes more than a million gas in one transaction, so what
	// allows less than that is the balance.
	[/gas required exceeds allowance \(\d{1,6}\)/i, TOO_LITTLE_NATIVE],
	[
		/gas required exceeds allowance/i,
		{
			code: ErrorCode.SIMULATION_FAILED,
			message:
				"The transaction needs more gas than the native balance pays for, or than one transaction may use.",
		},
	],
	[
		/exceeds balance|insufficient[ -]balance/i,
		{ code: ErrorCode.INSUFFICIENT_FUNDS, message: "The token balance does not cover it." },
	],
	[
		/exceeds allowance|insufficient[ -]allowance/i,
		{
			code: ErrorCode.SIMULATION_FAILED,
			message: "The contract is not approved to spend this token.",
		},
	],
	[
		/MinReceivedAmountNotReached|INSUFFICIENT_OUTPUT_AMOUNT/,
		{
			code: ErrorCode.PRICE_MOVED,
			message: "The price moved past the slippage limit. Get a new quote.",
		},
	],
];

function field(error: unknown, key: string): unknown {
	return Reflect.get(Object(error), key);
}

function stringField(error: unknown, key: string): string | undefined {
	const value = field(error, key);
	return typeof value === "string" && value !== "" ? value : undefined;
}

/** What follows "execution reverted", or hardhat's longer way to say it. */
function reasonIn(text: string): string | undefined {
	const reason = text
		.replace(
			/^(?:execution|vm exception while processing transaction:) reverted(?: with reason(?: string)?)?:?\s*/i,
			""
		)
		.replace(/\.$/, "");
	return reason === "" || /^for an unknown reason/i.test(reason) ? undefined : reason;
}

function revertReason(chain: unknown[]): string | undefined {
	for (const error of chain) {
		const name = stringField(error, "name");
		const said =
			name === "ContractFunctionRevertedError"
				? (stringField(error, "reason") ??
					stringField(field(error, "data"), "errorName") ??
					stringField(error, "signature"))
				: name === "ExecutionRevertedError"
					? (stringField(error, "details") ?? stringField(error, "shortMessage"))
					: undefined;
		const reason = said && reasonIn(said);
		if (reason) return reason;
	}
	return undefined;
}

/** "Too many requests": EIP-1474's code, QuickNode's, Base's own endpoint's and Alchemy's. */
const RATE_LIMIT_CODES: readonly unknown[] = [-32005, -32007, -32016, 429];
const INTERNAL_ERROR = -32603;

/** An endpoint that did not do what it was asked, as opposed to a contract that said no. */
function endpointFailure(chain: unknown[], urls: readonly string[]): Known | undefined {
	const request = chain.find((error) =>
		["HttpRequestError", "RpcRequestError"].includes(stringField(error, "name") ?? "")
	);
	if (request === undefined) return undefined;

	const status = field(request, "status");
	if (status === 429 || RATE_LIMIT_CODES.includes(field(request, "code"))) {
		return {
			code: ErrorCode.RPC_ERROR,
			message:
				"The chain's RPC is rate limiting. Wait, or set another endpoint with `fibx config set-rpc`.",
		};
	}
	if (stringField(request, "name") === "RpcRequestError") {
		const details = stringField(request, "details") ?? "";
		// Monad's words, which viem does not know.
		if (/^insufficient balance/i.test(details)) return TOO_LITTLE_NATIVE;
		const said = plainText(redactUrls(details, urls), 200);
		return {
			code: ErrorCode.RPC_ERROR,
			message: `The chain's RPC refused the request${said ? `: ${said.replace(/\.$/, "")}` : ""}.`,
		};
	}
	if (typeof status !== "number") return RPC_DOWN;
	return {
		code: ErrorCode.RPC_ERROR,
		message: `The chain's RPC answered with HTTP ${status}. Check its URL, or set another endpoint with \`fibx config set-rpc\`.`,
	};
}

/**
 * True when a contract said no. viem also calls an endpoint's internal error on
 * a read one, which told people that a swap would fail because an RPC hiccuped.
 */
function isRevert(chain: unknown[], names: readonly (string | undefined)[]): boolean {
	if (names.includes("ExecutionRevertedError")) return true;
	if (!names.includes("ContractFunctionRevertedError")) return false;
	return !chain.some(
		(error) =>
			field(error, "code") === INTERNAL_ERROR &&
			!/revert/i.test(stringField(error, "details") ?? "")
	);
}

/**
 * What went wrong, in one shape for the CLI and the MCP tools.
 *
 * A FibxError speaks for itself. Anything else came from viem, the network or
 * a wallet, and is read by type; its text is used only when nothing is known
 * about it, without URLs (they carry RPC API keys) or control characters.
 */
export function explainError(error: unknown): ErrorReport {
	const typed = findFibxError(error);
	if (typed) {
		return {
			code: typed.code,
			message: typed.message,
			...(typed.details ? { details: typed.details } : {}),
		};
	}

	const chain = causes(error);
	const names = chain.map((e) => stringField(e, "name"));

	const reverted = isRevert(chain, names);
	const reason = reverted ? revertReason(chain) : undefined;
	const byReason = BY_REASON.find(([pattern]) => reason !== undefined && pattern.test(reason));
	if (byReason) return { ...byReason[1] };

	const byName = BY_NAME.find(([name]) => names.includes(name));
	if (byName) return { ...byName[1] };

	if (reverted) {
		const what = names.includes("CallExecutionError")
			? "The contract refused the call"
			: "The transaction would revert";
		return {
			code: ErrorCode.SIMULATION_FAILED,
			message: `${what}${reason ? `: ${plainText(reason, 200)}` : " without giving a reason"}.`,
		};
	}

	return (
		endpointFailure(chain, urlsIn(chain)) ?? {
			code: ErrorCode.UNKNOWN_ERROR,
			message: plainText(redactUrls(rawText(error), urlsIn(chain)), 200) || "Unknown error.",
		}
	);
}

/** The endpoints an error is about, for their keys not to end up in its text. */
function urlsIn(chain: unknown[]): string[] {
	return chain.flatMap((error) => stringField(error, "url") ?? []);
}

/** viem's one-line summary where there is one, else the message's first line. */
function rawText(error: unknown): string {
	const short = stringField(error, "shortMessage");
	if (short) return short;
	const message = error instanceof Error ? error.message : String(error);
	return message.split("\n", 1)[0] ?? message;
}

/** The unabridged text for someone debugging, safe to show and bounded. */
export function rawErrorText(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return plainText(redactUrls(text, urlsIn(causes(error))), 2_000);
}
