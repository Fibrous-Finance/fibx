import { formatUnits, type Address } from "viem";
import { getChainConfig } from "../chain/constants.js";
import { POOL_ABI, POOL_DATA_PROVIDER_ABI } from "./abi/aave.js";
import { AAVE_V3_POOL } from "./constants.js";
import { batchingClient, readReserves } from "./reserves.js";
import { toFraction } from "./risk.js";

export interface AaveMarket {
	symbol: string;
	address: Address;
	/** Percent a year, compounded. */
	supplyApy: number;
	borrowApy: number;
	/** False where Aave lends the asset only inside an eMode, which FibX does not enter. */
	borrowingEnabled: boolean;
	/** No new supply or borrow; repaying and withdrawing still work. */
	frozen: boolean;
	/** Nothing works. */
	paused: boolean;
	/** Token units. */
	totalSupply: string;
	totalBorrow: string;
	/** What is left to borrow or withdraw at the moment. */
	availableLiquidity: string;
	/** Whole tokens. Null where there is no cap. */
	supplyCap: number | null;
	borrowCap: number | null;
	/** Fractions: 0.75 is 75%. */
	ltv: number;
	liquidationThreshold: number;
}

const SECONDS_PER_YEAR = 365 * 24 * 60 * 60;

/**
 * Aave quotes a yearly rate and compounds it every second, so what an account
 * earns or owes after a year is more: 4.59% is 4.70%, and 60% is 82%.
 */
function toApy(rate: bigint): number {
	const perSecond = Number(formatUnits(rate, 27)) / SECONDS_PER_YEAR;
	return Math.expm1(SECONDS_PER_YEAR * Math.log1p(perSecond)) * 100;
}

const toCap = (cap: bigint) => (cap === 0n ? null : Number(cap));

/** Every active market. Throws when they cannot be read: an empty list would say Aave has none. */
export async function getAaveMarkets(): Promise<AaveMarket[]> {
	const client = batchingClient(getChainConfig("base"));
	const { dataProvider, reserves } = await readReserves(client);
	const data = { address: dataProvider, abi: POOL_DATA_PROVIDER_ABI } as const;

	const markets = await Promise.all(
		reserves.map(async ({ symbol, address }) => {
			const args = [address] as const;
			const [totals, config, caps, paused, liquidity] = await Promise.all([
				client.readContract({ ...data, functionName: "getReserveData", args }),
				client.readContract({ ...data, functionName: "getReserveConfigurationData", args }),
				client.readContract({ ...data, functionName: "getReserveCaps", args }),
				client.readContract({ ...data, functionName: "getPaused", args }),
				client.readContract({
					address: AAVE_V3_POOL,
					abi: POOL_ABI,
					functionName: "getVirtualUnderlyingBalance",
					args,
				}),
			]);
			const [, , totalSupply, , totalBorrow, supplyRate, borrowRate] = totals;
			const [decimals, ltv, threshold, , , , borrowingEnabled, , active, frozen] = config;
			const [borrowCap, supplyCap] = caps;
			const units = (amount: bigint) => formatUnits(amount, Number(decimals));
			return {
				active,
				market: {
					symbol,
					address,
					supplyApy: toApy(supplyRate),
					borrowApy: toApy(borrowRate),
					borrowingEnabled,
					frozen,
					paused,
					totalSupply: units(totalSupply),
					totalBorrow: units(totalBorrow),
					availableLiquidity: units(liquidity),
					supplyCap: toCap(supplyCap),
					borrowCap: toCap(borrowCap),
					ltv: toFraction(ltv),
					liquidationThreshold: toFraction(threshold),
				},
			};
		})
	);
	return markets.filter(({ active }) => active).map(({ market }) => market);
}
