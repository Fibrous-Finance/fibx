import { exceeds } from "./amount.js";
import { isUnknownTool, ToolError } from "./rpc.js";
import { shortAddress } from "./status.js";
import type { Terms } from "./types.js";

export type Explained = {
	title: string;
	detail?: string;
	/** The unabridged text, for a disclosure. Absent when the card already shows it. */
	raw?: string;
	severity: "error" | "warning";
	/** What the card can do about it. */
	action?: "policy" | "requote" | "connect" | "refresh" | "pick-from" | "pick-to";
};

/** What was being tried, and from which wallet, for the errors whose sentence depends on it. */
export type ErrorContext = { terms?: Terms; balance?: string; wallet?: string };

type Headline = Omit<Explained, "severity" | "raw"> & { warning?: true };

/**
 * A headline per server code (src/lib/errors.ts). The server's own message is
 * the detail, except where it talks to someone at a terminal.
 */
const BY_CODE: Record<string, Headline> = {
	POLICY_BLOCKED: { title: "Blocked by your signing policy", action: "policy" },
	NOT_AUTHENTICATED: {
		title: "No wallet is connected",
		detail: "Connect one to go on.",
		action: "connect",
	},
	// The server's sentence says how to get the same wallet back, which connecting
	// one here does not do for every kind of session.
	SESSION_EXPIRED: { title: "Your session has expired", action: "connect" },
	TOKEN_AMBIGUOUS: {
		title: "Several tokens have this name",
		detail: "FibX cannot tell which one is meant, so it does not trade any of them by name.",
	},
	ROUTE_NOT_FOUND: { title: "No route for this swap" },
	// Not a price that moved: the answer itself could not be trusted, and wider
	// slippage would only let more of it through.
	ROUTE_REJECTED: { title: "FibX refused this quote", action: "requote" },
	PRICE_MOVED: { title: "The price moved", action: "requote", warning: true },
	PRICE_IMPACT: {
		title: "This swap loses too much of its value",
		detail: "A new quote shows how much, and asks before going on.",
		action: "requote",
	},
	INSUFFICIENT_FUNDS: { title: "Insufficient balance" },
	SIMULATION_FAILED: { title: "The simulation failed" },
	WALLET_REJECTED: {
		title: "Rejected in your wallet",
		detail: "The swap was not sent.",
		warning: true,
	},
	WALLET_ERROR: { title: "The wallet could not do this" },
	// Only ever about the approval before a swap: the server waits for that one's
	// receipt, and leaves the swap's own to get_tx_status.
	TX_REVERTED: { title: "The approval failed, so the swap was not sent" },
	TX_REPLACED: {
		title: "The approval was replaced in your wallet, so the swap was not sent",
		warning: true,
	},
	CANCELLED: { title: "Cancelled", warning: true },
	RPC_ERROR: { title: "The network did not answer" },
	FIBROUS_ERROR: { title: "Fibrous did not answer" },
	PRIVY_ERROR: { title: "The Privy wallet could not do this" },
	DECRYPTION_FAILED: { title: "The imported key cannot be read" },
	// Every chain on the card is one FibX offers, so it is the wallet that lacks it.
	UNSUPPORTED_CHAIN: { title: "Your wallet is not connected on this chain", action: "connect" },
	INVALID_AMOUNT: { title: "This amount cannot be used" },
	VALIDATION_ERROR: { title: "FibX did not accept this" },
};

/** The policy's refusals end by naming a command. The rules are on this card. */
const COMMAND_SENTENCE = /[^.]*`fibx [^`]*`[^.]*\.\s*/g;

/**
 * So do these. The card says itself what an approval before a failed swap left
 * behind, and has a button that pairs a wallet: a server that is running never
 * sees one that was paired from a terminal.
 */
const TERMINAL_ADVICE =
	/[.,] (The approval before it went through|Pair again with `|then run `fibx auth connect)[^]*/;

/** An error in words someone can act on. */
export function explainError(err: unknown, context: ErrorContext = {}): Explained {
	const said = err instanceof Error ? err.message : String(err);
	const message = said.replace(TERMINAL_ADVICE, ".");
	const explained = describe(err, message, context);
	// With a code, the server wrote the message, and its raw text is news only
	// where the two differ. Without one, the message is all there is.
	const coded = err instanceof ToolError && err.code !== undefined;
	const raw = coded ? (err.raw === said ? undefined : err.raw) : said;
	return raw === undefined || raw === explained.title ? explained : { ...explained, raw };
}

function describe(
	err: unknown,
	message: string,
	{ terms, balance, wallet }: ErrorContext
): Explained {
	const code = err instanceof ToolError ? err.code : undefined;

	if (code === "TOKEN_NOT_SUPPORTED") {
		const token = stringIn(err, "token");
		const isTo = token !== undefined && token.toLowerCase() === terms?.to.toLowerCase();
		return {
			title: `"${token ?? "This token"}" is not on this chain`,
			detail: "Pick one from the list.",
			severity: "error",
			action: isTo ? "pick-to" : "pick-from",
		};
	}

	const signer = stringIn(err, "walletAddress");
	if (code === "WALLET_ERROR" && wallet && signer && !isSame(signer, wallet)) {
		return {
			title: "Another wallet is connected now",
			detail: `This card showed ${shortAddress(wallet)}, and FibX signs with ${shortAddress(signer)} since. Nothing was sent.`,
			severity: "warning",
			action: "refresh",
		};
	}

	if (code === "CONFIRMATION_REQUIRED") {
		if (factIn(err, "changed") === true) {
			return {
				title: "This card was out of date",
				detail: message,
				severity: "warning",
				action: "refresh",
			};
		}
		// Its message is about the user. This is the user.
		const command = stringIn(err, "command");
		return command
			? {
					title: "This one is done from a terminal",
					detail: `Run \`${command}\` there.`,
					severity: "error",
				}
			: { title: "Not confirmed, so nothing changed", severity: "warning" };
	}

	const known = code === undefined ? undefined : BY_CODE[code];
	if (known) {
		const { warning, detail = message, ...headline } = known;
		const severity = warning ? "warning" : "error";
		if (code === "POLICY_BLOCKED") {
			return { ...headline, detail: detail.replace(COMMAND_SENTENCE, "").trim(), severity };
		}
		if (code === "INSUFFICIENT_FUNDS" && terms && balance && exceeds(terms.amount, balance)) {
			const numbers = `You have ${balance} ${terms.from}; this needs ${terms.amount}.`;
			return { ...headline, detail: numbers, severity };
		}
		return { ...headline, detail, severity };
	}

	// This card and the server are one package, so nothing else leaves a tool out.
	if (isUnknownTool(err)) {
		return {
			title: "FibX is read-only here",
			detail: "It was started with --read-only, so it changes nothing and sends nothing.",
			severity: "warning",
		};
	}
	if (/request timed out/i.test(message)) {
		return { title: "No answer in time", severity: "error" };
	}
	if (/input validation error/i.test(message)) {
		return { title: "FibX did not accept this request", severity: "error" };
	}
	const firstLine = message.split("\n", 1)[0]!.trim();
	return {
		title: firstLine.length > 120 ? `${firstLine.slice(0, 120)}…` : firstLine,
		severity: "error",
	};
}

const isSame = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** One of the typed facts a server error carries beside its sentence. */
function factIn(err: unknown, ...path: string[]): unknown {
	let value = err instanceof ToolError ? err.details : undefined;
	for (const key of path) {
		if (typeof value !== "object" || value === null) return undefined;
		value = Reflect.get(value, key) as unknown;
	}
	return value;
}

function stringIn(err: unknown, ...path: string[]): string | undefined {
	const value = factIn(err, ...path);
	return typeof value === "string" ? value : undefined;
}

/**
 * Nobody knows yet what became of a swap. It answers a simulation too, when another
 * call is sending the same one right now.
 */
export function isUnconfirmed(err: unknown): boolean {
	return err instanceof ToolError && err.code === "TX_UNCONFIRMED";
}

/**
 * Whether an error from swap_tokens proves that the swap was not sent. Only a
 * refusal the server put a code on does. A call that timed out proves nothing:
 * the request can still be open in a wallet, and approving it sends the swap.
 */
export function provesNotSent(err: unknown): boolean {
	return (
		err instanceof ToolError &&
		err.code !== undefined &&
		err.code !== "UNKNOWN_ERROR" &&
		!isUnconfirmed(err)
	);
}

/** The transaction an error is about, if it names one. */
export function hashIn(err: unknown): string | undefined {
	return stringIn(err, "txHash");
}

/** The approval that had gone through by the time the swap after it failed. */
export function approvalIn(err: unknown): string | undefined {
	const hasIt = stringIn(err, "approval", "status") === "confirmed";
	return hasIt ? stringIn(err, "approval", "txHash") : undefined;
}
