import type { SessionTypes } from "@walletconnect/types";
import { getSdkError } from "@walletconnect/utils";
import { assertSaved, getSignClient, GOODBYE_MS, withTimeout } from "./client.js";
import { withReason } from "./errors.js";
import { buildOptionalNamespaces, firstAccountAddress } from "./namespaces.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";

export interface PairedSession {
	topic: string;
	address: string;
}

export async function createPairing(): Promise<{
	uri: string;
	approval: () => Promise<PairedSession>;
}> {
	const signClient = await getSignClient();

	// The proposal itself can fail before a URI exists — the relay may be
	// unreachable. Left unwrapped, that raw SDK error escapes the FibxError
	// contract every other path here honours, and both the CLI formatter and
	// the MCP error handler fall back to UNKNOWN_ERROR.
	let uri: string | undefined;
	let approval: () => Promise<SessionTypes.Struct>;
	try {
		({ uri, approval } = await signClient.connect({
			optionalNamespaces: buildOptionalNamespaces(),
		}));
	} catch (error) {
		throw new FibxError(
			ErrorCode.WALLET_ERROR,
			withReason("Could not open a WalletConnect pairing", error)
		);
	}

	if (!uri) {
		throw new FibxError(
			ErrorCode.WALLET_ERROR,
			"WalletConnect returned no pairing URI. Try again."
		);
	}

	return {
		uri,
		approval: async () => {
			let session: SessionTypes.Struct;
			try {
				session = await approval();
			} catch (error) {
				// Rejection and timeout arrive the same way; the wallet's own
				// message is the most useful thing to show.
				throw new FibxError(
					ErrorCode.WALLET_ERROR,
					withReason("Wallet did not approve the connection", error)
				);
			}

			const { topic } = session;
			const address = firstAccountAddress(session.namespaces);
			let problem = "Wallet approved the connection but shared no account.";
			if (address) {
				try {
					await assertSaved();
					return { topic, address };
				} catch (error) {
					problem = withReason("The connection could not be saved", error);
				}
			}
			// Nothing will ever sign with it, so the wallet should not list it.
			await endWalletConnectSession(topic);
			throw new FibxError(ErrorCode.WALLET_ERROR, problem);
		},
	};
}

/**
 * Tells the wallet that a session is over, and has the SDK drop the keys to it.
 *
 * Best-effort on purpose. The user has already moved on, so an unreachable relay
 * or a session the wallet dropped first must not hold them up.
 */
export async function endWalletConnectSession(topic: string): Promise<void> {
	const disconnect = async () => {
		const signClient = await getSignClient();
		await signClient.disconnect({ topic, reason: getSdkError("USER_DISCONNECTED") });
	};
	try {
		// A rejection would be caught below, but a stall is not a rejection:
		// disconnect() reaches Relayer.connect(), which retries five times with
		// 15s timeouts plus backoff. A reachable-but-blackholed relay would hold
		// the terminal for minutes after the user asked to leave.
		await withTimeout(disconnect(), GOODBYE_MS);
	} catch {
		// Already gone, unreachable, or too slow.
	}
}

/**
 * The session FibX signs through. The SDK reads its store once per process, and
 * opening a second client does not change that, so a running MCP server never
 * sees what `fibx auth connect` paired beside it. The error has to say so, or it
 * sends people round in circles.
 */
export async function getActiveSession(topic: string): Promise<SessionTypes.Struct> {
	const signClient = await getSignClient();
	try {
		const session = signClient.session.get(topic);
		// The SDK clears out what has expired, but not while it is offline.
		if (session.expiry * 1000 > Date.now()) return session;
	} catch {
		// Not one the SDK knows.
	}
	throw new FibxError(
		ErrorCode.SESSION_EXPIRED,
		"The WalletConnect session is no longer active. Pair again with `fibx auth connect`, and restart " +
			"the MCP server if one was running. An agent can pair without a restart, with connect_wallet."
	);
}
