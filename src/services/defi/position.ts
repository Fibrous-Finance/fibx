import { formatUnits, type Address } from "viem";
import { readableSession } from "../auth/session.js";
import { getChainConfig } from "../chain/constants.js";
import { ORACLE_ABI, POOL_ABI, POOL_DATA_PROVIDER_ABI } from "./abi/aave.js";
import { AAVE_V3_POOL } from "./constants.js";
import { batchingClient, readReserves } from "./reserves.js";
import { readAccount, type Account } from "./risk.js";

export interface AaveBalance {
	symbol: string;
	/** Token units, with the interest up to now. */
	amount: string;
	usd: number;
}

export interface AaveSupply extends AaveBalance {
	usedAsCollateral: boolean;
}

/**
 * All a wallet has in Aave and all it owes.
 *
 * Aave's own totals count collateral only. A supply it gives no borrowing power
 * is missing from them, and that is every new USDC supply on Base: a wallet with
 * 50,000 dollars in Aave read as one with nothing there.
 */
export interface AavePosition extends Omit<Account, "debtUsd"> {
	/** Largest first, like the borrows. */
	supplies: AaveSupply[];
	borrows: AaveBalance[];
	suppliedUsd: number;
	borrowedUsd: number;
	netUsd: number;
}

export async function getAavePosition(user: Address): Promise<AavePosition> {
	const client = batchingClient(getChainConfig("base"));
	const { dataProvider, oracle, reserves } = await readReserves(client);
	const assets = reserves.map(({ address }) => address);
	const data = { address: dataProvider, abi: POOL_DATA_PROVIDER_ABI } as const;
	const [account, prices, configs, holdings] = await Promise.all([
		client.readContract({
			address: AAVE_V3_POOL,
			abi: POOL_ABI,
			functionName: "getUserAccountData",
			args: [user],
		}),
		client.readContract({
			address: oracle,
			abi: ORACLE_ABI,
			functionName: "getAssetsPrices",
			args: [assets],
		}),
		Promise.all(
			assets.map((asset) =>
				client.readContract({
					...data,
					functionName: "getReserveConfigurationData",
					args: [asset],
				})
			)
		),
		Promise.all(
			assets.map((asset) =>
				client.readContract({
					...data,
					functionName: "getUserReserveData",
					args: [asset, user],
				})
			)
		),
	]);

	const supplies: AaveSupply[] = [];
	const borrows: AaveBalance[] = [];
	reserves.forEach(({ symbol }, i) => {
		const decimals = Number(configs[i]![0]);
		const value = (units: bigint): AaveBalance => ({
			symbol,
			amount: formatUnits(units, decimals),
			usd: Number(formatUnits(units * prices[i]!, decimals + 8)),
		});
		const [supplied, , owed, , , , , , usedAsCollateral] = holdings[i]!;
		if (supplied > 0n) supplies.push({ ...value(supplied), usedAsCollateral });
		if (owed > 0n) borrows.push(value(owed));
	});

	const total = (list: AaveBalance[]) => list.reduce((sum, { usd }) => sum + usd, 0);
	const byValue = (a: AaveBalance, b: AaveBalance) => b.usd - a.usd;
	const suppliedUsd = total(supplies);
	const borrowedUsd = total(borrows);
	const { debtUsd: _sameAsBorrowed, ...standing } = readAccount(account);
	return {
		...standing,
		supplies: supplies.sort(byValue),
		borrows: borrows.sort(byValue),
		suppliedUsd,
		borrowedUsd,
		netUsd: suppliedUsd - borrowedUsd,
	};
}

/** The signed-in wallet's own. Reading takes its address only, so an expired session will do. */
export async function getOwnAavePosition(): Promise<{ wallet: Address; position: AavePosition }> {
	const wallet = readableSession().walletAddress as Address;
	return { wallet, position: await getAavePosition(wallet) };
}
