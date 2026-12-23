import type { QuoteResult } from "./quote.js";

/**
 * What the server's tools answer with, as far as this app reads it. The other
 * half of each shape is the handler in src/mcp/handlers.
 */

export type SessionKind = "walletconnect" | "privy" | "private-key";

export type AuthStatus = {
	authenticated: boolean;
	/**
	 * There is a session and its token has run out. `authenticated` is false for
	 * it, and the wallet it was for is still named below.
	 */
	sessionExpired: boolean;
	walletAddress: string | null;
	sessionType: SessionKind | null;
	chain: string;
	requiresApprovalPerTransaction: boolean;
	fibrousStatus: string;
};

export type Balances = Record<string, string>;

/** One rule, named as `fibx policy set` names it, and what it is set to. */
export type RuleLine = {
	rule: string;
	values: string[];
	/** What the last 24 hours took of a daily limit, in the same units. */
	used?: string;
};

export type PolicyState =
	| { state: "active"; lines: RuleLine[]; path: string }
	| { state: "absent" | "unreadable"; path: string; message: string };

/** What someone asks to trade. `amount` is their text, "" when there is none yet. */
export type Terms = { from: string; to: string; amount: string; slippage: number };

/** A chain's own coin, and how much of it "use the whole balance" leaves for the fee. */
export type NativeCoin = { symbol: string; reserve: string };

/**
 * What open_fibx returns. A re-opened conversation replays an old one, which can
 * be from an earlier release: then only `chain`, `auth` and `terms` are sure to
 * look like this.
 */
export type Snapshot = {
	/** When it was taken, ISO. */
	asOf: string;
	chain: string;
	auth: AuthStatus;
	balances: Balances | null;
	policy: PolicyState;
	terms: Terms | null;
	quote: QuoteResult | null;
	quoteError: { code: string; message: string; details?: Record<string, unknown> } | null;
};

export type TokenInfo = {
	symbol: string;
	name: string;
	address: string;
	decimals: number;
	price?: string;
};

export type TokenList = { chain: string; tokens: TokenInfo[] };

export type Pairing = { uri: string; qrDataUri?: string; pairingId: string };

/** Wrapping and unwrapping the chain's coin are one for one, and go to its own contract. */
export type Operation = "wrap" | "unwrap" | "swap";

/** The part swap_tokens answers with whether or not it sent anything. */
type SwapResult = {
	operation: Operation;
	amountIn: string;
	amountOut: string;
	minReceived: string;
	tokenIn: string;
	tokenOut: string;
	/** The contract the transaction goes to. */
	router: string;
	chain: string;
};

export type SimulateResult = SwapResult & {
	success: true;
	mode: string;
	requiresApproval: boolean;
	/**
	 * Set where no endpoint can run an approval and the swap that needs it in a
	 * row. The balance and the policy were checked for the swap, and that was all.
	 */
	simulated?: "approval only";
	/** Percent, null when a price is missing. */
	priceImpact: number | null;
	estimatedGas?: string;
	/** In the chain's own coin, with its symbol: "0.000004 ETH". */
	estimatedFee?: string;
};

export type BroadcastResult = SwapResult & { txHash: string; explorer?: string };

type Sides = {
	from: string;
	/** The contract it went to. Null for one that creates a contract. */
	to: string | null;
};
export type TxStatusResult = { hash: string; chain: string; explorer?: string } & (
	| ({ status: "confirmed" | "reverted"; blockNumber: string; gasUsed: string } & Sides)
	| ({ status: "pending" } & Sides)
	/** It can still turn into any of the others: a node may not have it yet. */
	| { status: "not_found" }
);

/** Something FibX signed on this machine, or asked a wallet to. Not whether it landed. */
export type Signed = {
	at: string;
	chain: string;
	/** An `Operation`, or anything else FibX signs. */
	action: string;
	amount?: string;
	token?: string;
	/** Absent when neither the wallet nor the network has answered. */
	txHash?: string;
	explorer?: string;
};

/** get_activity, newest first. */
export type ActivityResult = { transactions: Signed[] };
