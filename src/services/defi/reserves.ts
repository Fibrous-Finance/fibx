import { createPublicClient, custom, isAddressEqual, type Address, type PublicClient } from "viem";
import type { ChainConfig } from "../chain/constants.js";
import { getPublicClient } from "../chain/rpc.js";
import { findToken, sameSymbol, type Token } from "../fibrous/tokens.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { plainText } from "../../lib/text.js";
import { POOL_ADDRESSES_PROVIDER_ABI, POOL_DATA_PROVIDER_ABI } from "./abi/aave.js";
import { AAVE_V3_POOL_ADDRESSES_PROVIDER, MARKETS_FIBROUS_LACKS } from "./constants.js";

/**
 * A client that puts everything asked in the same tick into one request. The
 * answers are then all of one block, and a rate limit counts one call where the
 * markets alone would be 75.
 */
export function batchingClient(chain: ChainConfig): PublicClient {
	return createPublicClient({
		chain: chain.viemChain,
		// The shared client underneath has retried enough by the time it fails.
		transport: custom(getPublicClient(chain), { retryCount: 0 }),
		batch: { multicall: { batchSize: 100_000 } },
	});
}

export interface Reserve {
	symbol: string;
	address: Address;
}

export interface Reserves {
	/** Where to ask about one market, or about one wallet in it. */
	dataProvider: Address;
	oracle: Address;
	reserves: Reserve[];
}

/** Every market Aave has on Base. */
export async function readReserves(client: PublicClient): Promise<Reserves> {
	const provider = {
		address: AAVE_V3_POOL_ADDRESSES_PROVIDER,
		abi: POOL_ADDRESSES_PROVIDER_ABI,
	} as const;
	const [dataProvider, oracle] = await Promise.all([
		client.readContract({ ...provider, functionName: "getPoolDataProvider" }),
		client.readContract({ ...provider, functionName: "getPriceOracle" }),
	]);
	const tokens = await client.readContract({
		address: dataProvider,
		abi: POOL_DATA_PROVIDER_ABI,
		functionName: "getAllReservesTokens",
	});
	return {
		dataProvider,
		oracle,
		reserves: tokens.map(({ symbol, tokenAddress }) => ({
			symbol: plainText(symbol, 32),
			address: tokenAddress,
		})),
	};
}

/**
 * The market a caller means, by symbol or address. ETH means the WETH market.
 *
 * Looked up in Aave's own list. Fibrous's, which this used to go through, lacks
 * GHO and EURC, so a debt in either could not be repaid; and it has tokens Aave
 * does not take, which were approved before Aave turned them down.
 */
export function findReserve(
	reserves: readonly Reserve[],
	wanted: string,
	chain: ChainConfig
): Reserve & { native: boolean } {
	const name = wanted.trim().toLowerCase();
	const native = name === chain.nativeSymbol.toLowerCase() || name === chain.nativeTokenAddress;
	const reserve = findToken(reserves, native ? chain.wrappedNativeAddress : wanted);
	if (reserve) return { ...reserve, native };
	throw new FibxError(
		ErrorCode.TOKEN_NOT_SUPPORTED,
		`Aave has no ${plainText(wanted, 60)} market on Base. It has ${reserves.map((r) => r.symbol).join(", ")}.`,
		{ token: wanted, markets: reserves.map((r) => r.symbol) }
	);
}

/**
 * Refuses when FibX knows this token by another symbol or other decimals, or
 * another token by this symbol.
 *
 * Aave's list and the decimals arrive over the RPC, and Fibrous's list from
 * another host. An RPC that lies about either turns "borrow 100 USDC" into
 * 10,000 of them, or "borrow 2 GHO" into 2 cbBTC.
 */
export function assertListsAgree(
	{ symbol, address }: Reserve,
	decimals: number,
	listed: readonly Token[],
	chain: ChainConfig
): void {
	const tokens = [...listed, ...MARKETS_FIBROUS_LACKS];
	const known = tokens.find((token) => isAddressEqual(token.address, address));
	const namesakes = tokens.filter((token) => sameSymbol(token.symbol, symbol));

	const conflict = !known
		? namesakes.length > 0 &&
			`puts ${symbol} at ${address}, and FibX knows it at ${namesakes.map((token) => token.address).join(", ")}`
		: !sameSymbol(known.symbol, symbol)
			? `calls the token at ${address} ${symbol}, and FibX knows it as ${known.symbol}`
			: known.decimals !== decimals &&
				`gives ${symbol} ${decimals} decimals, and FibX knows it with ${known.decimals}`;
	if (!conflict) return;
	throw new FibxError(
		ErrorCode.RPC_ERROR,
		`The chain's RPC ${conflict}. One of the two is wrong, so nothing is signed. ` +
			`If you set a custom RPC, go back to the built-in ones with \`fibx config reset-rpc ${chain.name}\`.`,
		{ symbol, address, decimals }
	);
}
