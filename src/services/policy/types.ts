import type { Address, Hex } from "viem";
import { z } from "zod";
import { CHAIN_NAMES, type ChainName } from "../chain/constants.js";

/**
 * A transaction as the policy sees it, normalised by whichever adapter caught
 * it: the local signer has bigints, a WalletConnect request has hex strings.
 */
export interface PolicyTransaction {
	chain: ChainName;
	/** The account that signs. */
	from?: Address;
	/** Absent for contract creation. */
	to?: Address;
	/** Native value in wei. */
	value: bigint;
	data?: Hex;
	/**
	 * The most this can cost in network fees, in wei: gas limit × max fee per
	 * gas. Absent over WalletConnect, where the wallet sets both and shows them.
	 */
	maxFeeWei?: bigint;
	/** No rule reads it. It goes on record, for the next process to know that it is taken. */
	nonce?: number;
}

/**
 * Chain keys are named, not free-form, and unknown top-level keys are refused,
 * because the file is meant to be hand-edited and a typo used to fail OPEN:
 * `{"maxvalue": {...}}` parsed to `{}` and permitted everything, and
 * `{"maxValue": {"Base": …}}` parsed intact while the evaluator — which looks
 * up the lowercase name — never saw it, so `policy show` reported a cap that
 * did not exist. Both now fail the parse, which `loadPolicy` turns into
 * "unreadable", which refuses everything and names the file.
 *
 * `partialRecord`, not `record`: zod 4 made `z.record(z.enum([...]), …)`
 * EXHAUSTIVE, so it would require every chain be present and reject the
 * single-chain policy the docs tell people to write.
 *
 * `allowedChains` stays free-form strings deliberately — the evaluator matches
 * it case-insensitively, so "Base" there is honoured rather than refused.
 */
const chainKey = z.enum(CHAIN_NAMES);

export const DECIMAL_AMOUNT = /^\d+(\.\d+)?$/;
const amount = z.string().regex(DECIMAL_AMOUNT, "must be a decimal amount, e.g. 0.05");
const addresses = z.array(z.string());

/**
 * A cap on one token. The decimals are stored with it because the evaluator
 * compares base units and must not have to ask the network what they are.
 */
const tokenCap = z.strictObject({
	symbol: z.string(),
	decimals: z.number().int().min(0).max(77),
	amount,
});
const tokenCaps = z
	// Not the zero address that stands for the chain's own coin: no transaction
	// ever moves "that token", so a cap on it would only look like one.
	.record(z.string().regex(/^0x(?!0{40}$)[0-9a-fA-F]{40}$/, "must be a token address"), tokenCap)
	.refine((caps) => {
		const addresses = Object.keys(caps).map((address) => address.toLowerCase());
		return new Set(addresses).size === addresses.length;
	}, "has two caps for one token");

export const policySchema = z.strictObject({
	/** ISO date. Past it, everything is refused. */
	expiry: z.string().optional(),
	allowedChains: z.array(z.string()).optional(),
	/** Percent. The widest slippage a swap may be signed with. */
	maxSlippage: amount.optional(),
	/** Native units one transaction may carry, e.g. { base: "0.05" }. */
	maxValue: z.partialRecord(chainKey, amount).optional(),
	/** Native units all transactions of a rolling 24 hours may carry. */
	dailyValue: z.partialRecord(chainKey, amount).optional(),
	/** Native units one transaction may pay in fees. Replaces the chain's built-in ceiling. */
	maxFee: z.partialRecord(chainKey, amount).optional(),
	/** Token units one transaction may move or approve, by token address. */
	maxToken: z.partialRecord(chainKey, tokenCaps).optional(),
	/** Token units a rolling 24 hours may move, by token address. */
	dailyToken: z.partialRecord(chainKey, tokenCaps).optional(),
	/** Who may end up with the wallet's native coin or tokens, besides the wallet. */
	allowedRecipients: z.partialRecord(chainKey, addresses).optional(),
	/** The addresses a transaction may be sent to — for a token, its contract. */
	allowedDestinations: z.partialRecord(chainKey, addresses).optional(),
});

export type Policy = z.infer<typeof policySchema>;
export type TokenCap = z.infer<typeof tokenCap>;
