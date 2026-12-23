import type { Address } from "viem";
import { readableSession } from "../auth/session.js";
import { CHAIN_NAMES, getChainConfig, type ChainConfig } from "../chain/constants.js";
import { getPublicClient } from "../chain/rpc.js";
import { getAavePosition, type AaveBalance, type AaveSupply } from "../defi/position.js";
import { getBalances } from "../fibrous/balances.js";
import { getTokens, PRICE_MAX_AGE_MS } from "../fibrous/tokens.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import { formatAmount } from "../../lib/parseAmount.js";
import { buildChainAssets, sumUsd, type Asset } from "./assets.js";

export interface ChainPortfolio {
	chain: string;
	/** Most valuable first. */
	assets: Asset[];
	/** Of the assets that have a price. */
	totalUsd: number;
}

export interface DeFiPosition {
	protocol: string;
	chain: string;
	/** Everything supplied. `collateralUsd` is the part of it that backs the debt. */
	suppliedUsd: number;
	collateralUsd: number;
	debtUsd: number;
	/** suppliedUsd less debtUsd. */
	netUsd: number;
	/** Null without debt. */
	healthFactor: number | null;
	supplies: AaveSupply[];
	borrows: AaveBalance[];
}

export interface Portfolio {
	wallet: string;
	chains: ChainPortfolio[];
	defi: DeFiPosition[];
	/** Of what could be read and has a price. */
	totalUsd: number;
	/** What the total is missing, and why. Absent when it is the whole. */
	incomplete?: { source: string; reason: string }[];
}

async function readChain(chain: ChainConfig, wallet: Address): Promise<ChainPortfolio> {
	const tokens = await getTokens(chain, PRICE_MAX_AGE_MS);
	const [native, held] = await Promise.all([
		getPublicClient(chain).getBalance({ address: wallet }),
		getBalances(tokens, wallet, chain),
	]);
	const assets = buildChainAssets(formatAmount(native, 18), held, tokens, chain);
	return { chain: chain.name, assets, totalUsd: sumUsd(assets) };
}

async function readAave(wallet: Address): Promise<DeFiPosition[]> {
	const position = await getAavePosition(wallet);
	if (position.supplies.length === 0 && position.borrows.length === 0) return [];
	return [
		{
			protocol: "Aave V3",
			chain: "base",
			suppliedUsd: position.suppliedUsd,
			collateralUsd: position.collateralUsd,
			debtUsd: position.borrowedUsd,
			netUsd: position.netUsd,
			healthFactor: position.healthFactor,
			supplies: position.supplies,
			borrows: position.borrows,
		},
	];
}

/**
 * Everything the wallet has, on every chain and in Aave.
 *
 * One source failing does not take the others down, but it is named: a wallet
 * with 19,000 dollars on Base once printed as one with 45, with nothing to say
 * that Base had not answered.
 */
export async function getPortfolio(): Promise<Portfolio> {
	const wallet = readableSession().walletAddress as Address;

	const incomplete: NonNullable<Portfolio["incomplete"]> = [];
	const orMissing = async <T>(source: string, read: () => Promise<T>): Promise<T | null> => {
		try {
			return await read();
		} catch (error) {
			incomplete.push({ source, reason: explainError(error).message });
			return null;
		}
	};
	const [aave, ...perChain] = await Promise.all([
		orMissing("Aave V3 on base", () => readAave(wallet)),
		...CHAIN_NAMES.map((name) =>
			orMissing(name, async () => readChain(getChainConfig(name), wallet))
		),
	]);
	if (incomplete.length === CHAIN_NAMES.length + 1) {
		throw new FibxError(
			ErrorCode.RPC_ERROR,
			`Nothing could be read. ${incomplete.map(({ source, reason }) => `${source}: ${reason}`).join(" ")}`,
			{ incomplete }
		);
	}

	const chains = perChain.filter((chain) => chain !== null);
	for (const { chain, assets } of chains) {
		const unpriced = assets.filter(({ usdValue }) => usdValue === null);
		if (unpriced.length === 0) continue;
		const symbols = unpriced.map(({ symbol }) => symbol).join(", ");
		incomplete.push({ source: chain, reason: `No current price for ${symbols}.` });
	}

	const defi = aave ?? [];
	const totalUsd =
		chains.reduce((sum, chain) => sum + chain.totalUsd, 0) +
		defi.reduce((sum, position) => sum + position.netUsd, 0);
	return {
		wallet,
		chains: chains
			.filter(({ assets }) => assets.length > 0)
			.sort((a, b) => b.totalUsd - a.totalUsd),
		defi,
		totalUsd,
		...(incomplete.length > 0 ? { incomplete } : {}),
	};
}
