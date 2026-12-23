/** Every kind of rule the signing policy has. rules.test.ts holds this to the server's grammar. */
export type RuleKind =
	| "maxValue"
	| "dailyValue"
	| "maxToken"
	| "dailyToken"
	| "maxFee"
	| "maxSlippage"
	| "allowedChains"
	| "allowedRecipients"
	| "allowedDestinations"
	| "expiry";

type Rule = {
	/** What a rule of this kind is about, and so what its name has to say. */
	per: "wallet" | "chain" | "token";
	/** What it bounds, and nothing it does not. `coin` is the chain's own. */
	bounds: (coin: string) => string;
	/** What a value looks like. */
	example: string;
};

export const RULES: Record<RuleKind, Rule> = {
	maxValue: {
		per: "chain",
		bounds: (coin) =>
			`The most ${coin} one transaction may carry. It does not see tokens: maxToken does.`,
		example: "0.05",
	},
	dailyValue: {
		per: "chain",
		bounds: (coin) => `The most ${coin} that may be sent, swapped or wrapped in any 24 hours.`,
		example: "0.2",
	},
	maxToken: {
		per: "token",
		bounds: () => "The most of one token a single transaction may move or approve.",
		example: "100",
	},
	dailyToken: {
		per: "token",
		bounds: () =>
			"The most of one token that may be sent, swapped or supplied in any 24 hours.",
		example: "500",
	},
	maxFee: {
		per: "chain",
		bounds: (coin) =>
			`The most ${coin} one transaction may pay in network fees. A wallet paired over WalletConnect sets its own fee, and this does not bind it.`,
		example: "0.005",
	},
	maxSlippage: {
		per: "wallet",
		bounds: () => "The widest slippage a swap may be signed with, in percent.",
		example: "1",
	},
	allowedChains: {
		per: "wallet",
		bounds: () => "The only chains anything may be signed on, separated by commas.",
		example: "base,monad",
	},
	allowedRecipients: {
		per: "chain",
		bounds: (coin) =>
			`The only addresses, besides this wallet, that may receive ${coin} or tokens, separated by commas.`,
		example: "0x…",
	},
	// The distinction the docs have lost twice: a token transfer goes `to` the
	// token's contract, and who receives it is inside the call.
	allowedDestinations: {
		per: "chain",
		bounds: () =>
			"The only addresses a transaction may be sent to, separated by commas. For a token that is the token's contract, so this does not limit who receives it.",
		example: "0x…",
	},
	expiry: {
		per: "wallet",
		bounds: () => "From this date on, nothing is signed.",
		example: "",
	},
};

/** The name `fibx policy set` knows the rule by. */
export function ruleName(kind: RuleKind, chain: string, token: string): string {
	switch (RULES[kind].per) {
		case "wallet":
			return kind;
		case "chain":
			return `${chain}.${kind}`;
		case "token":
			return `${chain}.${kind}.${token}`;
	}
}
