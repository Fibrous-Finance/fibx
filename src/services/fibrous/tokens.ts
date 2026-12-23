import { erc20Abi, isAddress, isAddressEqual, type Address } from "viem";
import { z } from "zod";
import type { ChainConfig } from "../chain/constants.js";
import { getPublicClient } from "../chain/rpc.js";
import { FIBROUS_GRAPH_URL, TOKEN_CACHE_TTL_MS } from "../../lib/config.js";
import { readCache, writeCache } from "../../lib/cache.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import { fetchJson } from "../../lib/fetch.js";
import { plainText } from "../../lib/text.js";

export interface Token {
	name: string;
	address: Address;
	decimals: number;
	symbol: string;
	/** USD, as the API writes it. Absent when it has none. */
	price?: string;
}

/** An address as an API writes it, in any case. */
export const addressField = z.custom<Address>(
	(value) => typeof value === "string" && isAddress(value, { strict: false })
);

const MAX_SYMBOL = 32;

/**
 * The list decides which contract "USDC" is and how many decimals an amount
 * has, so a response is checked before it is cached for a day. One bad row is
 * dropped; a response with no good one is an error, not an empty chain.
 */
const tokenSchema = z.object({
	name: z.string().transform((s) => plainText(s, 80)),
	address: addressField,
	decimals: z.number().int().min(0).max(77),
	symbol: z
		.string()
		.transform((s) => plainText(s, MAX_SYMBOL))
		.pipe(z.string().min(1)),
	price: z
		.union([z.string(), z.number()])
		.nullish()
		.transform((price) => (Number(price) > 0 ? String(price) : undefined)),
});

/**
 * Whether a row leaves the tokens that FibX knows by itself where they are. The
 * native coin is at the zero address, where there is no contract to ask: a row
 * with USDC there made "send 2 USDC" send 2 ETH. Its wrapped token and USDC are
 * pinned, because a contract can call itself anything.
 */
function fitsChain({ address, symbol, decimals }: Token, chain: ChainConfig): boolean {
	const { nativeSymbol, nativeTokenAddress, wrappedNativeAddress, usdcAddress } = chain;
	const known = [
		{ address: nativeTokenAddress, symbol: nativeSymbol },
		// WETH, WHYPE, WMON.
		{ address: wrappedNativeAddress, symbol: `W${nativeSymbol}` },
		{ address: usdcAddress, symbol: "USDC" },
	];
	return (
		known.every(
			(token) => isAddressEqual(address, token.address) === sameSymbol(symbol, token.symbol)
		) &&
		(address !== nativeTokenAddress || decimals === chain.viemChain.nativeCurrency.decimals)
	);
}

function parseTokens(body: unknown, chain: ChainConfig): Token[] {
	// The API sends an array; it used to send an object keyed by address.
	const rows = body !== null && typeof body === "object" ? Object.values(body) : [];
	const tokens = rows.flatMap((row) => {
		const parsed = tokenSchema.safeParse(row);
		return parsed.success && fitsChain(parsed.data, chain) ? [parsed.data] : [];
	});
	if (tokens.length === 0) throw new Error("the response held no tokens");
	return tokens;
}

/** Prices older than this are not shown as today's or used to judge a swap. */
export const PRICE_MAX_AGE_MS = 5 * 60 * 1000;

const inFlight = new Map<string, Promise<Token[]>>();

/**
 * One call reads the list up to four times. With an old one at hand, a host that
 * hangs costs a short wait, and is left alone for a while after that.
 */
const WITH_OLD_LIST = { timeoutMs: 5_000, retries: 1 };
const RETRY_AFTER_MS = 30_000;
const failedAt = new Map<string, number>();

/**
 * The tokens Fibrous serves on a chain.
 *
 * Names, addresses and decimals keep for a day, and the last good list outlives
 * an outage. Prices do not: a caller that shows or judges by one passes
 * PRICE_MAX_AGE_MS, and gets the list without prices if fresh ones cannot be had.
 */
export async function getTokens(
	chain: ChainConfig,
	maxAgeMs: number = TOKEN_CACHE_TTL_MS
): Promise<Token[]> {
	const key = `tokens-v2-${chain.fibrousNetwork}`;
	const fresh = readCache<Token[]>(key, maxAgeMs);
	if (fresh) return fresh;

	const old = readCache<Token[]>(key, Number.POSITIVE_INFINITY)?.map(
		({ price: _outdated, ...token }): Token => token
	);
	if (old && Date.now() - (failedAt.get(key) ?? 0) < RETRY_AFTER_MS) return old;

	let request = inFlight.get(key);
	if (!request) {
		const url = `${FIBROUS_GRAPH_URL}/${chain.fibrousNetwork}/tokens`;
		request = fetchJson(url, old ? WITH_OLD_LIST : {})
			.then((body) => {
				const tokens = parseTokens(body, chain);
				writeCache(key, tokens);
				failedAt.delete(key);
				return tokens;
			})
			.finally(() => inFlight.delete(key));
		inFlight.set(key, request);
	}

	try {
		return await request;
	} catch (error) {
		failedAt.set(key, Date.now());
		if (old) return old;
		throw new FibxError(
			ErrorCode.FIBROUS_ERROR,
			`Failed to fetch tokens: ${error instanceof Error ? error.message : String(error)}`,
			undefined,
			{ cause: error }
		);
	}
}

/** USD₮0 is on no keyboard; people type USDT0. */
const typed = (symbol: string) => symbol.toLowerCase().replaceAll("₮", "t");

/** Case is not a difference either: a list has XAUT0 where the contract says XAUt0. */
export const sameSymbol = (a: string, b: string): boolean => typed(a) === typed(b);

export function findToken<T extends Pick<Token, "symbol" | "address">>(
	tokens: readonly T[],
	symbolOrAddress: string
): T | undefined {
	const wanted = symbolOrAddress.trim();
	if (/^0x/i.test(wanted)) {
		return tokens.find((t) => t.address.toLowerCase() === wanted.toLowerCase());
	}

	const matches = tokens.filter((t) => sameSymbol(t.symbol, wanted));
	// Picking either of two contracts that share a symbol could buy a
	// counterfeit, and the list, not the user, would have chosen it.
	if (matches.length > 1) {
		throw new FibxError(
			ErrorCode.TOKEN_AMBIGUOUS,
			`Several tokens are called "${wanted}". Use the address: ${matches.map((t) => t.address).join(", ")}.`
		);
	}
	return matches[0];
}

/**
 * On the list's word alone: for showing, and for revoking, which a wrong number
 * cannot harm. What moves or caps money goes through resolveVerifiedToken.
 */
export async function resolveToken(
	symbolOrAddress: string,
	chain: ChainConfig,
	maxAgeMs?: number
): Promise<Token> {
	const token = findToken(await getTokens(chain, maxAgeMs), symbolOrAddress);
	if (token) return token;
	throw new FibxError(
		ErrorCode.TOKEN_NOT_SUPPORTED,
		`Token "${plainText(symbolOrAddress, 60)}" not found on ${chain.name}. See \`fibx tokens --chain ${chain.name}\`.`,
		{ token: symbolOrAddress, chain: chain.name }
	);
}

/**
 * resolveToken, for a token that gets signed for or capped.
 *
 * The list alone decides what "1 USDC" is: with 8 decimals in it instead of 6,
 * that was 100 USDC, and at another token's address, that token. So the contract
 * has to say the same, and what it says comes over the chain's RPC, not from
 * Fibrous.
 */
export async function resolveVerifiedToken(
	symbolOrAddress: string,
	chain: ChainConfig
): Promise<Token> {
	const token = await resolveToken(symbolOrAddress, chain);
	if ((await disagreement(token, chain)) === null) return token;

	// The list is kept for a day, and what was wrong in it may be right by now.
	const latest = await resolveToken(symbolOrAddress, chain, 0);
	const error = await disagreement(latest, chain);
	if (error) throw error;
	return latest;
}

/** The rows whose contracts have said the same. They never change, so a server asks once. */
const confirmed = new Set<string>();

/** Null when a token's contract says what the list says of it. */
async function disagreement(token: Token, chain: ChainConfig): Promise<FibxError | null> {
	const { address, symbol, decimals } = token;
	// The chain's own coin has no contract, and parseTokens lets nothing else
	// through at its address.
	if (address === chain.nativeTokenAddress) return null;
	const row = [chain.name, address.toLowerCase(), symbol, decimals].join(" ");
	if (confirmed.has(row)) return null;

	const contract = await askContract(address, chain);
	if (contract?.decimals === decimals && sameSymbol(contract.symbol, symbol)) {
		confirmed.add(row);
		return null;
	}
	const found = contract
		? `the contract there says ${contract.symbol} with ${contract.decimals}`
		: "no token answers there";
	return new FibxError(
		ErrorCode.FIBROUS_ERROR,
		`Fibrous's token list has ${symbol} with ${decimals} decimals at ${address}, and ${found}. ` +
			"One of them is wrong, so nothing was signed.",
		{ address, listed: { symbol, decimals }, contract }
	);
}

/** What the contract at an address says of itself, or null when that is no token. */
async function askContract(address: Address, chain: ChainConfig) {
	const token = { address, abi: erc20Abi } as const;
	try {
		const [symbol, decimals] = await getPublicClient(chain).multicall({
			allowFailure: false,
			contracts: [
				{ ...token, functionName: "symbol" },
				{ ...token, functionName: "decimals" },
			],
		});
		return { symbol: plainText(symbol, MAX_SYMBOL), decimals };
	} catch (error) {
		// Nobody answered, which says nothing about the token.
		if (explainError(error).code === ErrorCode.RPC_ERROR) throw error;
		return null;
	}
}
