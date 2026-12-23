import type { SessionKind } from "./types.js";

export type ConnectStatus = {
	status: "pending" | "connected" | "failed" | "unknown";
	address?: string;
	error?: string;
};

/**
 * Every fibx tool answers with JSON in its last text block; a sentence about it
 * can come first. It is decoded here and nowhere else, and fails loudly on
 * anything else: an `undefined` would surface as a blank app with nothing to
 * search for.
 */
export function parseToolJson<T>(result: { content?: { type: string; text?: string }[] }): T {
	const text = result.content?.filter((c) => c.type === "text").at(-1)?.text;
	if (text === undefined) throw new Error("Tool result carried no text block");
	return JSON.parse(text) as T;
}

/** A wallet address or a transaction hash, at a length that fits a line. */
export function shortAddress(address: string): string {
	return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export function describeSession(kind: SessionKind): {
	label: string;
	approvesPerTransaction: boolean;
	policyIsOnlyBound: boolean;
	/** What ending it does, besides signing out. */
	ending: string;
} {
	switch (kind) {
		case "walletconnect":
			return {
				label: "Your own wallet, over WalletConnect",
				approvesPerTransaction: true,
				policyIsOnlyBound: false,
				ending: "Your wallet is disconnected. Pair it again to sign from it.",
			};
		case "privy":
			return {
				label: "A Privy wallet",
				approvesPerTransaction: false,
				policyIsOnlyBound: false,
				ending: "The wallet stays with Privy. Sign in by email again to use it.",
			};
		case "private-key":
			return {
				label: "A private key on this machine",
				approvesPerTransaction: false,
				policyIsOnlyBound: true,
				ending: "The imported key is deleted from this machine. Without a copy of it somewhere else, this wallet and everything in it are lost.",
			};
	}
}
