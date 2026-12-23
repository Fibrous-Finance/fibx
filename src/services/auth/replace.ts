import { ErrorCode, FibxError } from "../../lib/errors.js";
import { withFileLock } from "../../lib/files.js";
import { walletConnectStore } from "../walletconnect/storage.js";
import {
	clearSession,
	loadSession,
	lostWithSession,
	saveSession,
	sessionPath,
	type Session,
} from "./session.js";

/**
 * Puts `next` in place of the session on this machine, or nothing, to log out.
 *
 * Every change of session comes through here, because the file is only half of a
 * WalletConnect one: replacing it alone leaves the wallet listing FibX as an
 * active connection, and the keys to that on disk.
 *
 * `agreed` is what somebody has said may go, in the words of `lostWithSession`.
 * Whoever asked a moment ago can leave it out: that is what is there now.
 */
export async function replaceSession(
	next: Session | null,
	agreed = lostWithSession()
): Promise<void> {
	// The file comes first. If it cannot be written, the session that was there
	// still works.
	const topic = await withFileLock(sessionPath(), () => {
		assertAgreed(agreed);
		const paired = pairedTopic();
		if (next) saveSession(next);
		else clearSession();
		return paired;
	});

	if (topic) {
		// Imported late, so a Privy or private-key path never loads the WalletConnect SDK.
		const { endWalletConnectSession } = await import("../walletconnect/connect.js");
		await endWalletConnectSession(topic);
	}
	// After that, because the SDK writes to its store when a session ends. Whatever
	// else is in there, such as a pairing nobody approved, has no use any more.
	if (next?.type !== "walletconnect") await walletConnectStore().destroy();
}

/**
 * Throws when replacing the session would cost more than what was agreed to. A
 * question can be minutes old by then, and a card in a chat much older: a key
 * that was imported since would go unasked, and there may be no other copy.
 */
export function assertAgreed(agreed: string | null): void {
	const lost = lostWithSession();
	if (!lost || lost === agreed) return;
	throw new FibxError(
		ErrorCode.CONFIRMATION_REQUIRED,
		`The wallet on this machine has changed in the meantime, and this would have deleted ${lost}. Nothing was deleted.`,
		{ changed: true }
	);
}

function pairedTopic(): string | undefined {
	try {
		return loadSession()?.wcTopic;
	} catch {
		// Damaged, so it names no pairing to end.
		return undefined;
	}
}
