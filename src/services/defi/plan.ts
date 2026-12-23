import { encodeFunctionData, maxUint256, parseEther, type Address } from "viem";
import type { ChainConfig } from "../chain/constants.js";
import { encodeApprove, encodeDeposit, encodeWithdraw, ERC20_ABI } from "../chain/erc20.js";
import type { Signer, TxRequest } from "../chain/signer.js";
import { getTokens } from "../fibrous/tokens.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { formatAmount, parseAmount } from "../../lib/parseAmount.js";
import { ORACLE_ABI, POOL_ABI, POOL_DATA_PROVIDER_ABI } from "./abi/aave.js";
import { AAVE_V3_POOL } from "./constants.js";
import { assertListsAgree, batchingClient, findReserve, readReserves } from "./reserves.js";
import { readAccount, toFraction, toUsd, type Account } from "./risk.js";

export type AaveAction = "supply" | "borrow" | "repay" | "withdraw";
export type AaveStep = "wrap" | "approve" | AaveAction | "unwrap";

/** The only rate mode Aave still has. */
const VARIABLE_RATE = 2n;
const NO_REFERRAL = 0;

/** One Aave market as this wallet meets it. Amounts are in base units. */
export interface Market {
	symbol: string;
	asset: Address;
	decimals: number;
	/** The caller said ETH, so what is withdrawn is unwrapped. */
	native: boolean;
	/** The WETH market, where ETH makes up for WETH the wallet lacks. */
	wrapsNative: boolean;
	priceUsd: number;
	/** What a dollar of this asset counts for against the debt. Zero when it backs nothing. */
	threshold: number;
	held: bigint;
	heldNative: bigint;
	allowance: bigint;
	supplied: bigint;
	debt: bigint;
	/** What the pool has left to pay out. The rest is lent. */
	liquidity: bigint;
	account: Account;
}

export async function readMarket(
	{ address: wallet, chain }: Pick<Signer, "address" | "chain">,
	wanted: string
): Promise<Market> {
	const client = batchingClient(chain);
	const { dataProvider, oracle, reserves } = await readReserves(client);
	const reserve = findReserve(reserves, wanted, chain);
	const asset = reserve.address;

	const data = { address: dataProvider, abi: POOL_DATA_PROVIDER_ABI } as const;
	const token = { address: asset, abi: ERC20_ABI } as const;
	const pool = { address: AAVE_V3_POOL, abi: POOL_ABI } as const;
	const prices = { address: oracle, abi: ORACLE_ABI } as const;
	const [
		listed,
		config,
		position,
		held,
		heldNative,
		allowance,
		liquidity,
		account,
		eMode,
		[price],
	] = await Promise.all([
		getTokens(chain),
		client.readContract({
			...data,
			functionName: "getReserveConfigurationData",
			args: [asset],
		}),
		client.readContract({ ...data, functionName: "getUserReserveData", args: [asset, wallet] }),
		client.readContract({ ...token, functionName: "balanceOf", args: [wallet] }),
		client.getBalance({ address: wallet }),
		client.readContract({ ...token, functionName: "allowance", args: [wallet, AAVE_V3_POOL] }),
		client.readContract({
			...pool,
			functionName: "getVirtualUnderlyingBalance",
			args: [asset],
		}),
		client.readContract({ ...pool, functionName: "getUserAccountData", args: [wallet] }),
		client.readContract({ ...pool, functionName: "getUserEMode", args: [wallet] }),
		client.readContract({ ...prices, functionName: "getAssetsPrices", args: [[asset]] }),
	]);

	const decimals = Number(config[0]);
	assertListsAgree(reserve, decimals, listed, chain);

	let threshold = config[2];
	if (eMode !== 0n) {
		// An eMode raises the threshold of the assets in it. Whether this one is
		// in it takes two more reads; assuming so errs towards caution.
		const category = await client.readContract({
			...pool,
			functionName: "getEModeCategoryCollateralConfig",
			args: [Number(eMode)],
		});
		const raised = BigInt(category.liquidationThreshold);
		if (raised > threshold) threshold = raised;
	}

	return {
		symbol: reserve.symbol,
		asset,
		decimals,
		native: reserve.native,
		wrapsNative: asset.toLowerCase() === chain.wrappedNativeAddress.toLowerCase(),
		priceUsd: toUsd(price!),
		threshold: position[8] ? toFraction(threshold) : 0,
		held,
		heldNative,
		allowance,
		supplied: position[0],
		debt: position[2],
		liquidity,
		account: readAccount(account),
	};
}

export interface Plan {
	/** Every transaction it takes, in order. */
	steps: { step: AaveStep; tx: TxRequest }[];
	/**
	 * What the action moves, in base units. Exact when the caller gave an
	 * amount; for "max" it is today's figure, and interest is still accruing.
	 */
	amount: bigint;
	/** ETH that is wrapped first, because the wallet holds too little WETH. */
	wrap: bigint;
}

export const isMax = (amount: string) => amount === "-1" || amount.toLowerCase() === "max";

/** The whole list of transactions a request takes, or why this wallet cannot do it. */
export function planAave(
	{ action, amount }: { action: AaveAction; amount: string },
	market: Market,
	{ address: wallet, chain }: Pick<Signer, "address" | "chain">
): Plan {
	const { asset, decimals, supplied, symbol } = market;

	switch (action) {
		case "supply": {
			const units = parseAmount(amount, decimals);
			assertCovered(units, market, chain);
			return payIn("supply", units, market, wallet, chain);
		}
		case "repay": {
			const asked = isMax(amount) ? null : parseAmount(amount, decimals);
			return payIn("repay", repayment(asked, market, chain), market, wallet, chain);
		}
		case "borrow": {
			const units = parseAmount(amount, decimals);
			assertAvailable(units, market);
			const data = encodeFunctionData({
				abi: POOL_ABI,
				functionName: "borrow",
				args: [asset, units, VARIABLE_RATE, NO_REFERRAL, wallet],
			});
			return {
				steps: [{ step: "borrow", tx: { to: AAVE_V3_POOL, data } }],
				amount: units,
				wrap: 0n,
			};
		}
		case "withdraw": {
			const all = isMax(amount);
			const units = all ? supplied : parseAmount(amount, decimals);
			if (supplied === 0n || units > supplied) {
				throw new FibxError(
					ErrorCode.INSUFFICIENT_FUNDS,
					supplied === 0n
						? `This wallet has no ${symbol} in Aave.`
						: `This wallet has ${describe(supplied, market)} in Aave, less than the ${amount} asked for.`,
					{ supplied: formatAmount(supplied, decimals) }
				);
			}
			assertAvailable(units, market);
			const data = encodeFunctionData({
				abi: POOL_ABI,
				functionName: "withdraw",
				args: [asset, all ? maxUint256 : units, wallet],
			});
			return {
				steps: [
					{ step: "withdraw", tx: { to: AAVE_V3_POOL, data } },
					...(market.native ? [unwrapStep(units, chain)] : []),
				],
				amount: units,
				wrap: 0n,
			};
		}
	}
}

export function unwrapStep(amount: bigint, chain: ChainConfig): Plan["steps"][number] {
	return { step: "unwrap", tx: { to: chain.wrappedNativeAddress, data: encodeWithdraw(amount) } };
}

/** Supply and repay: get the tokens together, allow the pool to take exactly those, act. */
function payIn(
	action: "supply" | "repay",
	amount: bigint,
	market: Market,
	wallet: Address,
	chain: ChainConfig
): Plan {
	const { asset, held, allowance } = market;
	const wrap = amount > held ? amount - held : 0n;
	const data =
		action === "supply"
			? encodeFunctionData({
					abi: POOL_ABI,
					functionName: "supply",
					args: [asset, amount, wallet, NO_REFERRAL],
				})
			: encodeFunctionData({
					abi: POOL_ABI,
					functionName: "repay",
					args: [asset, amount, VARIABLE_RATE, wallet],
				});

	const steps: Plan["steps"] = [];
	if (wrap > 0n) {
		const tx = { to: chain.wrappedNativeAddress, data: encodeDeposit(), value: wrap };
		steps.push({ step: "wrap", tx });
	}
	if (allowance < amount) {
		steps.push({
			step: "approve",
			tx: { to: asset, data: encodeApprove(AAVE_V3_POOL, amount) },
		});
	}
	steps.push({ step: action, tx: { to: AAVE_V3_POOL, data } });
	return { steps, amount, wrap };
}

/**
 * A ten-thousandth on top of the debt, for the interest that accrues until a
 * repayment lands: most of an hour at 100% a year. The pool never takes more
 * than is owed.
 */
const INTEREST_SHARE = 10_000n;

/** How much to hand the pool: all that is owed and a little more, or the part asked for. */
function repayment(asked: bigint | null, market: Market, chain: ChainConfig): bigint {
	const { debt, held, heldNative, wrapsNative } = market;
	if (debt === 0n) {
		throw new FibxError(
			ErrorCode.VALIDATION_ERROR,
			`This wallet owes Aave no ${market.symbol}, so there is nothing to repay.`
		);
	}
	const everything = debt + debt / INTEREST_SHARE + 1n;
	const wanted = asked !== null && asked < everything ? asked : everything;
	const least = wanted < debt ? wanted : debt;
	assertCovered(least, market, chain);

	// The extra for interest is worth having, not worth failing for: it stops at
	// what the wallet can spare.
	const reserve = parseEther(chain.nativeReserve);
	const spareNative = wrapsNative && heldNative > reserve ? heldNative - reserve : 0n;
	const affordable = held + spareNative < wanted ? held + spareNative : wanted;
	return affordable > least ? affordable : least;
}

const describe = (amount: bigint, { symbol, decimals }: Market) =>
	`${formatAmount(amount, decimals)} ${symbol}`;

/** Asked before anything is approved: an approval for a payment that cannot follow is pure risk. */
function assertCovered(needed: bigint, market: Market, chain: ChainConfig): void {
	const { held, heldNative, wrapsNative } = market;
	if (held + (wrapsNative ? heldNative : 0n) >= needed) return;
	const has =
		describe(held, market) +
		(wrapsNative ? ` and ${formatAmount(heldNative, 18)} ${chain.nativeSymbol}` : "");
	throw new FibxError(
		ErrorCode.INSUFFICIENT_FUNDS,
		`This takes ${describe(needed, market)}, and the wallet has ${has}.`,
		{ needed: formatAmount(needed, market.decimals), held: formatAmount(held, market.decimals) }
	);
}

/** Past this the pool's own arithmetic underflows, and it reverts without a reason. */
function assertAvailable(amount: bigint, market: Market): void {
	const { liquidity, decimals } = market;
	if (amount <= liquidity) return;
	throw new FibxError(
		ErrorCode.SIMULATION_FAILED,
		`Aave can pay out ${describe(liquidity, market)} at the moment; the rest is lent. ` +
			"Ask for less, or try again later.",
		{ available: formatAmount(liquidity, decimals) }
	);
}
