import { plainText } from "../../lib/text.js";

/**
 * What the wallet itself answered, as opposed to a failure on the way to it.
 *
 * sign-client rejects with the wallet's JSON-RPC error straight off the wire, a
 * plain `{ code, message }`. A relay or socket failure is a real Error instead,
 * so the two are told apart by shape rather than guessed at.
 */
export function isWalletAnswer(error: unknown): error is { code: number; message: string } {
	return (
		typeof error === "object" &&
		error !== null &&
		!(error instanceof Error) &&
		"code" in error &&
		typeof error.code === "number" &&
		"message" in error &&
		typeof error.message === "string"
	);
}

/**
 * Whether a wallet's answer says that it signed nothing.
 *
 * An error alone does not: a wallet signs and broadcasts in one go, so its node
 * may have timed out over a transaction that is on its way.
 */
export function isDecline(error: unknown): boolean {
	if (!isWalletAnswer(error)) return false;
	const { code, message } = error;
	// These come before anything is signed: the person's own "no", a method or
	// account that is not allowed, a network the wallet does not have, and
	// WalletConnect's own for what the session does not cover.
	if ([4001, 4100, 4200, 4902].includes(code) || (code > 5000 && code < 5200)) return true;
	const saysNo = /reject|den(y|ied)|declin|cancel/i.test(message);
	// WalletConnect's code for a rejection. MetaMask sends it for whatever goes
	// wrong, a failed broadcast included, and only the words tell. Zerion has none.
	if (code === 5000) return saysNo || !plainText(message);
	// Nodes reject transactions as well, and Go's HTTP client calls a timeout
	// "request canceled". It has to have been the user.
	return saysNo && /\buser\b/i.test(message);
}

/**
 * What went wrong, followed by the other side's reason if it gave one. Wallets
 * are not obliged to: Zerion sends an empty message on Cancel, which left the
 * sentence trailing a colon.
 */
export function withReason(what: string, error: unknown): string {
	const given: unknown =
		typeof error === "object" && error !== null && "message" in error ? error.message : error;
	const reason = typeof given === "string" ? plainText(given) : "";
	return reason ? `${what}: ${reason}` : `${what}.`;
}
