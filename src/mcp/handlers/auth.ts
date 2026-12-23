import { randomUUID } from "node:crypto";
import { assertAgreed, replaceSession } from "../../services/auth/replace.js";
import {
	isSessionExpired,
	loadSession,
	lossOf,
	lostWithSession,
} from "../../services/auth/session.js";
import { CHAIN_NAMES, getChainConfig, SUPPORTED_CHAINS } from "../../services/chain/constants.js";
import { configService } from "../../services/config/config.js";
import { parseRpcUrl, setCustomRpc } from "../../services/config/rpc-url.js";
import { checkHealth } from "../../services/fibrous/health.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import { redactUrls } from "../../lib/text.js";
import type { Consent } from "../consent.js";

export async function handleGetAuthStatus({ chain }: { chain: string }) {
	const config = getChainConfig(chain);
	const session = loadSession();
	const expired = session !== null && isSessionExpired(session);
	return {
		authenticated: session !== null && !expired,
		/** The wallet is still there; signing with it takes a new login. */
		sessionExpired: expired,
		walletAddress: session?.walletAddress ?? null,
		sessionType: session?.type ?? null,
		authType: session?.type ?? null,
		requiresApprovalPerTransaction: session?.type === "walletconnect",
		chain: config.name,
		fibrousStatus: (await checkHealth(config)) ?? "unreachable",
	};
}

export interface ConfigArgs {
	action: "set-rpc" | "get-rpc" | "reset-rpc" | "list";
	chain?: string;
	url?: string;
}

/** An RPC URL is a credential as often as not, so none is shown past its host. */
export async function handleConfigAction({ action, chain, url }: ConfigArgs, consent: Consent) {
	if (action === "list") {
		const custom = configService.getConfig().rpcUrls;
		const rpcUrls = Object.fromEntries(
			CHAIN_NAMES.flatMap((name) =>
				custom[name] ? [[name, redactUrls(custom[name])] as const] : []
			)
		);
		return { action, rpcUrls };
	}
	if (action === "reset-rpc" && !chain) {
		configService.resetAll();
		return { action, rpcUrls: {} };
	}
	if (!chain) {
		throw new FibxError(ErrorCode.VALIDATION_ERROR, `Pass \`chain\` for ${action}.`);
	}

	const config = getChainConfig(chain);
	const [builtIn] = SUPPORTED_CHAINS[config.name].rpcUrls;
	if (action === "reset-rpc") {
		configService.resetRpcUrl(config.name);
		return { action, chain: config.name, url: builtIn };
	}
	if (action === "get-rpc") {
		const custom = configService.getRpcUrl(config.name);
		return {
			action,
			chain: config.name,
			url: custom ? redactUrls(custom) : builtIn,
			custom: custom !== undefined,
		};
	}

	if (!url) throw new FibxError(ErrorCode.VALIDATION_ERROR, "Pass `url` for set-rpc.");
	const { host } = parseRpcUrl(url);
	await consent(
		`Let ${host} answer for ${config.name}? FibX would believe what it says about your balances, fees and transactions, and it would see your address.`,
		`fibx config set-rpc ${config.name} <url>`
	);
	await setCustomRpc(config, url);
	return { action, chain: config.name, url: redactUrls(url) };
}

type PairingState =
	| { status: "pending" }
	| { status: "connected"; address: string }
	| { status: "failed"; error: string };

/**
 * Pending pairings, keyed by an id handed back to the caller. The MCP server is
 * one long-lived process, so this needs no persistence — and a pairing that
 * outlives the process is not resumable anyway.
 */
const pairings = new Map<string, PairingState>();

/** The wallet a card has on it, from `get_auth_status` when it was drawn. */
export interface ShownWallet {
	walletAddress?: string | null;
	sessionType?: string | null;
}

/**
 * For the card's own buttons. Pressing one agrees to losing the key that the
 * card shows, and no other: a card stays in the chat while the user signs in
 * somewhere else.
 */
export function byClickOn({ walletAddress, sessionType }: ShownWallet): Consent {
	return async () => {
		const shown = walletAddress && sessionType === "private-key";
		assertAgreed(shown ? lossOf({ walletAddress, type: sessionType }) : null);
	};
}

/**
 * Asks before an imported key goes, and returns what may. A session that signing
 * in brings back goes unasked.
 */
async function agreeToLoss(
	question: string,
	command: string,
	consent: Consent
): Promise<string | null> {
	const lost = lostWithSession();
	if (lost) {
		await consent(`${question} That deletes ${lost}. There may be no other copy.`, command);
	}
	return lost;
}

export async function handleConnectWallet(consent: Consent) {
	const agreed = await agreeToLoss("Connect another wallet?", "fibx auth connect", consent);

	// Loaded here, so a server nobody pairs with never loads the WalletConnect SDK.
	const { pairWallet } = await import("../../services/auth/pair.js");
	const { uri, approved } = await pairWallet(agreed);
	const pairingId = randomUUID();
	pairings.set(pairingId, { status: "pending" });

	// Resolve in the background: an MCP tool call must not block for as long as
	// someone takes to find their phone.
	void approved().then(
		(address) => pairings.set(pairingId, { status: "connected", address }),
		(error: unknown) =>
			pairings.set(pairingId, { status: "failed", error: explainError(error).message })
	);

	return { uri, pairingId };
}

/** "unknown" is not a state a pairing reaches: this process does not hold the id. */
export async function handleGetConnectStatus({ pairingId }: { pairingId: string }) {
	return pairings.get(pairingId) ?? { status: "unknown" as const };
}

export async function handleLogout(consent: Consent) {
	await replaceSession(null, await agreeToLoss("Log out?", "fibx auth logout", consent));
	return { ok: true, message: "Logged out. Session cleared." };
}
