import {
	decodeFunctionData,
	encodeAbiParameters,
	encodeErrorResult,
	encodeEventTopics,
	encodeFunctionResult,
	maxUint256,
	multicall3Abi,
	numberToHex,
	parseAbi,
	parseUnits,
	type Address,
	type Hash,
	type Hex,
} from "viem";
import { RpcFailure, type FakeNetwork, type SentTransaction } from "./network.js";
import { SUPPORTED_CHAINS } from "../services/chain/constants.js";
import {
	ORACLE_ABI,
	POOL_ABI,
	POOL_ADDRESSES_PROVIDER_ABI,
	POOL_DATA_PROVIDER_ABI,
} from "../services/defi/abi/aave.js";
import { AAVE_V3_POOL, AAVE_V3_POOL_ADDRESSES_PROVIDER } from "../services/defi/constants.js";

/** One market, with what the test's only wallet has in it. Token amounts are in base units. */
export interface FakeMarket {
	symbol: string;
	address: Address;
	decimals: number;
	/** Dollars. */
	price: number;
	/** Basis points, both. */
	ltv: number;
	threshold: number;
	borrowing: boolean;
	frozen: boolean;
	paused: boolean;
	/** Whole tokens. Zero is no cap. */
	supplyCap: number;
	borrowCap: number;
	/** Yearly rates as fractions. */
	supplyRate: number;
	borrowRate: number;
	/** Everybody else's. */
	totalSupplied: bigint;
	totalBorrowed: bigint;
	held: bigint;
	/** What the pool may take. */
	allowance: bigint;
	supplied: bigint;
	debt: bigint;
	collateral: boolean;
}

interface World {
	native: bigint;
	markets: FakeMarket[];
}

interface Call {
	to?: Address;
	data?: Hex;
	value?: Hex | bigint;
}

interface Result {
	data: Hex;
	logs: { address: Address; topics: Hex[]; data: Hex }[];
}

const WETH = SUPPORTED_CHAINS.base.wrappedNativeAddress;
const MULTICALL = "0xca11bde05977b3631167028862be2a173976ca11";
const DATA_PROVIDER: Address = "0x00000000000000000000000000000000000000d1";
const ORACLE: Address = "0x00000000000000000000000000000000000000d2";
/** What a hostile endpoint would answer when asked for the pool. */
export const IMPOSTOR: Address = "0x000000000000000000000000000000000000bEEF";

const PROVIDER_ABI = [
	...POOL_ADDRESSES_PROVIDER_ABI,
	...parseAbi(["function getPool() view returns (address)"]),
] as const;
const TOKEN_ABI = parseAbi([
	"function balanceOf(address) view returns (uint256)",
	"function allowance(address, address) view returns (uint256)",
	"function approve(address, uint256) returns (bool)",
	"function deposit() payable",
	"function withdraw(uint256)",
	"error Error(string)",
]);

const same = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();

type Refusal = Extract<(typeof POOL_ABI)[number], { type: "error" }>["name"];
const aaveRefuses = (errorName: Refusal) =>
	new RpcFailure(3, "execution reverted", encodeErrorResult({ abi: POOL_ABI, errorName }));
const tokenRefuses = (reason: string) =>
	new RpcFailure(
		3,
		`execution reverted: ${reason}`,
		encodeErrorResult({ abi: TOKEN_ABI, errorName: "Error", args: [reason] })
	);
/** What WETH does: no reason given. */
const bareRevert = () => new RpcFailure(3, "execution reverted", "0x");

const market = (
	symbol: string,
	address: Address,
	decimals: number,
	price: number,
	rest: Partial<FakeMarket> = {}
): FakeMarket => ({
	symbol,
	address,
	decimals,
	price,
	ltv: 0,
	threshold: 0,
	borrowing: true,
	frozen: false,
	paused: false,
	supplyCap: 0,
	borrowCap: 0,
	supplyRate: 0.02,
	borrowRate: 0.05,
	totalSupplied: parseUnits("1000000", decimals),
	totalBorrowed: parseUnits("400000", decimals),
	held: 0n,
	allowance: 0n,
	supplied: 0n,
	debt: 0n,
	collateral: false,
	...rest,
});

/**
 * Aave V3 on Base in memory, behind a FakeNetwork.
 *
 * It runs the calldata FibX signs: the checks Aave makes, in Aave's order, the
 * balances they change and the events they leave. So a test can say what a
 * wallet ends up with, not which function was called.
 */
export class FakeAave {
	native = parseUnits("10", 18);
	/** Clear it for an endpoint without eth_simulateV1. */
	runsBundles = true;
	/** Runs as a transaction arrives: wait to hold it up, or throw an RpcFailure to lose it. */
	onBroadcast: () => void | Promise<void> = () => {};
	/** The wallet's eMode category and the threshold it gives. */
	eMode = { id: 0, threshold: 0 };
	readonly gasPerStep = 200_000n;

	#world: Pick<World, "markets"> = {
		markets: [
			market("WETH", WETH, 18, 2_000, { ltv: 8_000, threshold: 8_300 }),
			// As on Base since 2026: it earns, and backs no new borrow.
			market("USDC", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", 6, 1, {
				threshold: 7_800,
			}),
			market("cbBTC", "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf", 8, 50_000, {
				ltv: 7_300,
				threshold: 7_800,
			}),
			market("cbETH", "0x2ae3f1ec7f1f5012cfeab0185bfc7aa3cf0dec22", 18, 2_200, {
				ltv: 7_500,
				threshold: 7_900,
				borrowing: false,
			}),
			// Not in Fibrous's list.
			market("GHO", "0x6bb7a212910682dcfdbd5bcbb3e28fb4e8da10ee", 18, 1),
		],
	};
	readonly #receipts = new Map<Hash, Result["logs"] | "reverted">();

	constructor(
		readonly network: FakeNetwork,
		readonly wallet: Address
	) {
		const onBase =
			(answer: (params: unknown[], next: () => unknown) => unknown) =>
			(params: unknown[], chain: string, next: () => unknown) =>
				chain === "base" ? answer(params, next) : next();

		network
			.on(
				"eth_getBalance",
				onBase(() => numberToHex(this.native))
			)
			.on(
				"eth_call",
				onBase(([call]) => this.#read(call as Call))
			)
			.on(
				"eth_estimateGas",
				onBase(([call]) => {
					this.#run(this.#copy(), call as Call);
					return numberToHex(this.gasPerStep);
				})
			)
			.on(
				"eth_simulateV1",
				onBase(([payload]) => this.#simulate(payload as SimulatePayload))
			)
			.on(
				"eth_sendRawTransaction",
				onBase(async (_params, next) => {
					await this.onBroadcast();
					const hash = (await next()) as Hash;
					this.#land(network.sent.at(-1)!);
					return hash;
				})
			)
			.on(
				"eth_getTransactionReceipt",
				onBase(([hash], next) => this.#receipt(hash as Hash, next()))
			);
	}

	market(symbol: string): FakeMarket {
		return this.#world.markets.find((m) => m.symbol === symbol)!;
	}

	/** Puts something in Aave for the wallet, in token units. */
	supply(symbol: string, amount: string): this {
		const target = this.market(symbol);
		target.supplied = parseUnits(amount, target.decimals);
		target.collateral = target.ltv > 0;
		return this;
	}

	owe(symbol: string, amount: string): this {
		const target = this.market(symbol);
		target.debt = parseUnits(amount, target.decimals);
		return this;
	}

	hold(symbol: string, amount: string): this {
		const target = this.market(symbol);
		target.held = parseUnits(amount, target.decimals);
		return this;
	}

	/** The calls it was sent, by name: "approve", "supply"… */
	get actions(): string[] {
		return this.network.sent.map(({ to, data }) => callOf(to, data).functionName);
	}

	#copy(): World {
		return structuredClone({ native: this.native, markets: this.#world.markets });
	}

	#keep(world: World): void {
		this.native = world.native;
		// In place, so a market a test took hold of stays the live one.
		world.markets.forEach((changed, i) => Object.assign(this.#world.markets[i]!, changed));
	}

	#land(tx: SentTransaction): void {
		if (this.network.outcome(tx) !== "success") return;
		const world = this.#copy();
		try {
			this.#receipts.set(tx.hash, this.#run(world, tx).logs);
			this.#keep(world);
		} catch {
			this.#receipts.set(tx.hash, "reverted");
		}
	}

	#receipt(hash: Hash, usual: unknown): unknown {
		const known = this.#receipts.get(hash);
		if (usual === null || known === undefined) return usual;
		if (known === "reverted") return { ...(usual as object), status: "0x0", logs: [] };
		const place = { blockNumber: "0x1", blockHash: hash, transactionHash: hash };
		const logs = known.map((log, i) => ({
			...log,
			...place,
			transactionIndex: "0x0",
			logIndex: numberToHex(i),
			removed: false,
		}));
		return { ...(usual as object), logs };
	}

	#simulate({ blockStateCalls }: SimulatePayload): unknown {
		if (!this.runsBundles) throw new RpcFailure(-32601, "the method does not exist");
		let world = this.#copy();
		const calls = blockStateCalls[0]!.calls.map((call) => {
			const next = structuredClone(world);
			const gasUsed = numberToHex(this.gasPerStep);
			try {
				const { data } = this.#run(next, call);
				world = next;
				return { status: "0x1", returnData: data, gasUsed, logs: [] };
			} catch (error) {
				if (!(error instanceof RpcFailure)) throw error;
				const { code, message, data } = error;
				return {
					status: "0x0",
					returnData: "0x",
					gasUsed,
					logs: [],
					error: { code, message, data },
				};
			}
		});
		return [{ number: "0x1", calls }];
	}

	#read(call: Call): Hex {
		if (!same(call.to, MULTICALL)) return this.#run(this.#copy(), call).data;
		const { functionName, args } = decodeFunctionData({ abi: multicall3Abi, data: call.data! });
		if (functionName === "getEthBalance") {
			return encodeAbiParameters([{ type: "uint256" }], [this.native]);
		}
		if (functionName !== "aggregate3") throw bareRevert();
		return encodeFunctionResult({
			abi: multicall3Abi,
			functionName,
			result: args[0].map(({ target, callData }) => {
				try {
					return {
						success: true,
						returnData: this.#read({ to: target, data: callData }),
					};
				} catch (error) {
					if (!(error instanceof RpcFailure)) throw error;
					return { success: false, returnData: error.data ?? "0x" };
				}
			}),
		});
	}

	/** One call against one state, which it changes. Throws what the chain would revert with. */
	#run(world: World, { to, data = "0x", value = 0n }: Call): Result {
		if (data === "0x") return { data: "0x", logs: [] };
		if (same(to, AAVE_V3_POOL)) return this.#pool(world, data);
		if (same(to, AAVE_V3_POOL_ADDRESSES_PROVIDER)) return answer(this.#addresses(data));
		if (same(to, DATA_PROVIDER)) return answer(this.#data(world, data));
		if (same(to, ORACLE)) {
			const { args } = decodeFunctionData({ abi: ORACLE_ABI, data });
			const result = args[0].map((asset) => priceOf(find(world, asset)));
			return answer(
				encodeFunctionResult({ abi: ORACLE_ABI, functionName: "getAssetsPrices", result })
			);
		}
		return answer(this.#token(world, find(world, to), data, BigInt(value)));
	}

	#addresses(data: Hex): Hex {
		const { functionName } = decodeFunctionData({ abi: PROVIDER_ABI, data });
		const result = {
			getPool: IMPOSTOR,
			getPoolDataProvider: DATA_PROVIDER,
			getPriceOracle: ORACLE,
		}[functionName];
		return encodeFunctionResult({ abi: PROVIDER_ABI, functionName, result });
	}

	#data(world: World, data: Hex): Hex {
		const abi = POOL_DATA_PROVIDER_ABI;
		const { functionName, args = [] } = decodeFunctionData({ abi, data });
		if (functionName === "getAllReservesTokens") {
			const result = world.markets.map(({ symbol, address }) => ({
				symbol,
				tokenAddress: address,
			}));
			return encodeFunctionResult({ abi, functionName, result });
		}
		const m = find(world, args[0]);
		const ray = (rate: number) => parseUnits(String(rate), 27);
		switch (functionName) {
			case "getReserveConfigurationData":
				return encodeFunctionResult({
					abi,
					functionName,
					result: [
						BigInt(m.decimals),
						BigInt(m.ltv),
						BigInt(m.threshold),
						10_500n,
						1_000n,
						m.threshold > 0,
						m.borrowing,
						false,
						true,
						m.frozen,
					],
				});
			case "getReserveCaps":
				return encodeFunctionResult({
					abi,
					functionName,
					result: [BigInt(m.borrowCap), BigInt(m.supplyCap)],
				});
			case "getPaused":
				return encodeFunctionResult({ abi, functionName, result: m.paused });
			case "getReserveData":
				return encodeFunctionResult({
					abi,
					functionName,
					result: [
						0n,
						0n,
						m.totalSupplied,
						0n,
						m.totalBorrowed,
						ray(m.supplyRate),
						ray(m.borrowRate),
						0n,
						0n,
						10n ** 27n,
						10n ** 27n,
						0,
					],
				});
			case "getUserReserveData":
				return encodeFunctionResult({
					abi,
					functionName,
					result: [m.supplied, 0n, m.debt, 0n, m.debt, 0n, 0n, 0, m.collateral],
				});
		}
	}

	#token(world: World, m: FakeMarket, data: Hex, value: bigint): Hex {
		const call = decodeFunctionData({ abi: TOKEN_ABI, data });
		switch (call.functionName) {
			case "balanceOf":
				return encodeAbiParameters([{ type: "uint256" }], [m.held]);
			case "allowance":
				return encodeAbiParameters([{ type: "uint256" }], [m.allowance]);
			case "approve":
				if (same(call.args[0], AAVE_V3_POOL)) m.allowance = call.args[1];
				return encodeAbiParameters([{ type: "bool" }], [true]);
			case "deposit":
				if (world.native < value) throw bareRevert();
				world.native -= value;
				m.held += value;
				return "0x";
			case "withdraw": {
				const [amount] = call.args;
				if (m.held < amount) throw bareRevert();
				m.held -= amount;
				world.native += amount;
				return "0x";
			}
		}
	}

	#pool(world: World, data: Hex): Result {
		const abi = POOL_ABI;
		const call = decodeFunctionData({ abi, data });
		switch (call.functionName) {
			case "getUserAccountData":
				return answer(
					encodeFunctionResult({
						abi,
						functionName: "getUserAccountData",
						result: this.#account(world),
					})
				);
			case "getUserEMode":
				return answer(encodeAbiParameters([{ type: "uint256" }], [BigInt(this.eMode.id)]));
			case "getEModeCategoryCollateralConfig":
				return answer(
					encodeFunctionResult({
						abi,
						functionName: "getEModeCategoryCollateralConfig",
						result: {
							ltv: this.eMode.threshold,
							liquidationThreshold: this.eMode.threshold,
							liquidationBonus: 10_100,
						},
					})
				);
			case "getVirtualUnderlyingBalance": {
				const m = find(world, call.args[0]);
				return answer(encodeAbiParameters([{ type: "uint128" }], [liquidityOf(m)]));
			}
			case "supply": {
				const m = find(world, call.args[0]);
				const amount = call.args[1];
				if (m.paused) throw aaveRefuses("ReservePaused");
				if (m.frozen) throw aaveRefuses("ReserveFrozen");
				const cap = parseUnits(String(m.supplyCap), m.decimals);
				if (cap > 0n && m.totalSupplied + amount > cap) {
					throw aaveRefuses("SupplyCapExceeded");
				}
				take(m, amount);
				if (m.supplied === 0n && m.ltv > 0) m.collateral = true;
				m.supplied += amount;
				m.totalSupplied += amount;
				return { data: "0x", logs: [] };
			}
			case "repay": {
				const m = find(world, call.args[0]);
				if (m.debt === 0n) throw aaveRefuses("NoDebtOfSelectedType");
				const paid = call.args[1] < m.debt ? call.args[1] : m.debt;
				take(m, paid);
				m.debt -= paid;
				return {
					data: encodeAbiParameters([{ type: "uint256" }], [paid]),
					logs: [this.#event("Repay", m, paid)],
				};
			}
			case "borrow": {
				const m = find(world, call.args[0]);
				if (m.frozen) throw aaveRefuses("ReserveFrozen");
				if (!m.borrowing) throw aaveRefuses("BorrowingNotEnabled");
				if (call.args[1] > liquidityOf(m)) throw bareRevert();
				m.debt += call.args[1];
				m.held += call.args[1];
				const [collateral, debt, , , ltv, health] = this.#account(world);
				if (ltv === 0n) throw aaveRefuses("LtvValidationFailed");
				if (health < 10n ** 18n) {
					throw aaveRefuses("HealthFactorLowerThanLiquidationThreshold");
				}
				if ((collateral * ltv) / 10_000n < debt) {
					throw aaveRefuses("CollateralCannotCoverNewBorrow");
				}
				return { data: "0x", logs: [] };
			}
			case "withdraw": {
				const m = find(world, call.args[0]);
				const paid = call.args[1] === maxUint256 ? m.supplied : call.args[1];
				if (paid > m.supplied) throw aaveRefuses("NotEnoughAvailableUserBalance");
				if (paid > liquidityOf(m)) throw bareRevert();
				m.supplied -= paid;
				m.held += paid;
				if (m.collateral && this.#account(world)[5] < 10n ** 18n) {
					throw aaveRefuses("HealthFactorLowerThanLiquidationThreshold");
				}
				return {
					data: encodeAbiParameters([{ type: "uint256" }], [paid]),
					logs: [this.#event("Withdraw", m, paid)],
				};
			}
		}
	}

	#event(eventName: "Withdraw" | "Repay", { address: reserve }: FakeMarket, amount: bigint) {
		const args = { reserve, user: this.wallet, to: this.wallet, repayer: this.wallet };
		return {
			address: AAVE_V3_POOL,
			topics: encodeEventTopics({ abi: POOL_ABI, eventName, args }) as Hex[],
			data:
				eventName === "Withdraw"
					? encodeAbiParameters([{ type: "uint256" }], [amount])
					: encodeAbiParameters([{ type: "uint256" }, { type: "bool" }], [amount, false]),
		};
	}

	/** getUserAccountData, worked out as Aave's GenericLogic does. */
	#account({ markets }: World) {
		const usd = (units: bigint, m: FakeMarket) =>
			(units * priceOf(m)) / 10n ** BigInt(m.decimals);
		let [collateral, debt, byLtv, byThreshold] = [0n, 0n, 0n, 0n];
		for (const m of markets) {
			debt += usd(m.debt, m);
			if (!m.collateral) continue;
			const backing = usd(m.supplied, m);
			collateral += backing;
			byLtv += backing * BigInt(m.ltv);
			byThreshold += backing * BigInt(this.eMode.id ? this.eMode.threshold : m.threshold);
		}
		const ltv = collateral === 0n ? 0n : byLtv / collateral;
		const threshold = collateral === 0n ? 0n : byThreshold / collateral;
		const room = (collateral * ltv) / 10_000n - debt;
		const health = debt === 0n ? maxUint256 : (byThreshold * 10n ** 14n) / debt;
		return [collateral, debt, room > 0n ? room : 0n, threshold, ltv, health] as const;
	}
}

interface SimulatePayload {
	blockStateCalls: { calls: Call[] }[];
}

const answer = (data: Hex): Result => ({ data, logs: [] });
const priceOf = ({ price }: FakeMarket) => parseUnits(String(price), 8);
const liquidityOf = ({ totalSupplied, totalBorrowed }: FakeMarket) => totalSupplied - totalBorrowed;

function find({ markets }: World, address: string | undefined): FakeMarket {
	const found = markets.find((m) => same(address, m.address));
	if (!found) throw bareRevert();
	return found;
}

/** transferFrom, with a token's own reasons for refusing. */
function take(m: FakeMarket, amount: bigint): void {
	if (m.allowance < amount) throw tokenRefuses("ERC20: transfer amount exceeds allowance");
	if (m.held < amount) throw tokenRefuses("ERC20: transfer amount exceeds balance");
	m.allowance -= amount;
	m.held -= amount;
}

/** What a sent transaction asked for. */
export function callOf(to: Address, data: Hex) {
	return same(to, AAVE_V3_POOL)
		? decodeFunctionData({ abi: POOL_ABI, data })
		: decodeFunctionData({ abi: TOKEN_ABI, data });
}
