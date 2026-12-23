import SignClient from "@walletconnect/sign-client";
import type { ISignClient } from "@walletconnect/types";
import { getWcProjectId } from "../../lib/config.js";
import { withReason } from "./errors.js";
import { walletConnectStore, type FileKeyValueStorage } from "./storage.js";
import { atEnd } from "../../lib/cleanup.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";

let client: Promise<ISignClient> | null = null;
let store: FileKeyValueStorage | undefined;

/**
 * One SignClient per process. Initialisation opens a relay connection, so
 * repeating it per command would pay that cost several times in a single run.
 */
export async function getSignClient(): Promise<ISignClient> {
	if (!client) {
		atEnd(closeSignClient);
		store = walletConnectStore();
		client = SignClient.init({
			projectId: getWcProjectId(),
			storage: store,
			// @walletconnect/logger writes pino records straight to the console,
			// so a cancelled transaction printed a bare
			// `{ time: …, level: 50, msg: '' }` above FibX's own output. Nothing
			// is lost by silencing it: every failure on this path surfaces as a
			// thrown FibxError.
			logger: "silent",
			// On by default, for reports of failed pairings. FibX sends nobody any.
			telemetryEnabled: false,
			metadata: {
				name: "FibX",
				description: "DeFi CLI and MCP server powered by Fibrous aggregation",
				url: "https://docs.fibrous.finance/fibx-agent",
				icons: ["https://fibrous.finance/favicon.ico"],
			},
		}).catch((error: unknown) => {
			client = null; // let the next command retry rather than caching a failure
			throw new FibxError(
				ErrorCode.WALLET_ERROR,
				withReason("Could not reach the WalletConnect relay", error)
			);
		});
	}
	return client;
}

/** Throws when what the SDK has cannot be put on disk, which it does not notice itself. */
export async function assertSaved(): Promise<void> {
	await store?.save();
}

/** How long the relay gets to say goodbye, to the wallet or to this process. */
export const GOODBYE_MS = 3_000;

/** Rejects if `work` has not settled within `ms`. */
export function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("timed out")), ms);
		void work.then(resolve, reject).finally(() => clearTimeout(timer));
	});
}

/**
 * Stops the heartbeat, closes the relay transport and clears the memo.
 * Idempotent.
 *
 * The heartbeat is not optional housekeeping. Core.initialize() calls
 * heartbeat.init() unconditionally, @walletconnect/heartbeat@1.2.2 registers a
 * plain setInterval with no unref(), and @walletconnect/core never calls
 * heartbeat.stop() anywhere. Closing the transport alone leaves that interval
 * running, so the command prints its result and then hangs forever.
 *
 * Deliberately not called from the pairing flow: the MCP server is long-lived
 * and must keep its session alive to sign with it.
 */
export async function closeSignClient(): Promise<void> {
	const pending = client;
	if (!pending) return;
	client = null;
	const close = async () => {
		const signClient = await pending;
		signClient.core.heartbeat.stop();
		await signClient.core.relayer.transportClose();
	};
	try {
		await withTimeout(close(), GOODBYE_MS);
	} catch {
		// Closing is best-effort — the process is exiting either way.
	}
}
