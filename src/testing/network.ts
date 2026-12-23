import { vi } from "vitest";
import {
	decodeFunctionData,
	encodeAbiParameters,
	encodeFunctionResult,
	erc20Abi,
	keccak256,
	multicall3Abi,
	numberToHex,
	pad,
	parseTransaction,
	recoverTransactionAddress,
	toEventSelector,
	type Address,
	type Hash,
	type Hex,
	type TransactionSerializedEIP1559,
} from "viem";
import { AAVE_V3_POOL } from "../services/defi/constants.js";
import { CHAIN_NAMES, SUPPORTED_CHAINS, type ChainName } from "../services/chain/constants.js";

export interface SentTransaction {
	chain: ChainName;
	/** From the signed bytes, not from the endpoint they were posted to. */
	chainId: number;
	from: Address;
	to: Address;
	value: bigint;
	data: Hex;
	nonce: number;
	gas: bigint;
	maxFeePerGas: bigint;
	hash: Hash;
}

export interface FakeToken {
	symbol: string;
	name: string;
	address: Address;
	decimals: number;
	price?: number;
}

const NATIVE: Address = "0x0000000000000000000000000000000000000000";

const TOKENS: Record<ChainName, FakeToken[]> = {
	base: [
		{ symbol: "ETH", name: "Ether", address: NATIVE, decimals: 18, price: 2_000 },
		{
			symbol: "WETH",
			name: "Wrapped Ether",
			address: "0x4200000000000000000000000000000000000006",
			decimals: 18,
			price: 2_000,
		},
		{
			symbol: "USDC",
			name: "USD Coin",
			address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
			decimals: 6,
			price: 1,
		},
		{
			symbol: "DAI",
			name: "Dai",
			address: "0x50c5725949a6f0c72e6c4a641f24049a917db0cb",
			decimals: 18,
			price: 1,
		},
	],
	hyperevm: [
		{ symbol: "HYPE", name: "Hyperliquid", address: NATIVE, decimals: 18, price: 25 },
		{
			symbol: "WHYPE",
			name: "Wrapped HYPE",
			address: "0x5555555555555555555555555555555555555555",
			decimals: 18,
			price: 25,
		},
	],
	monad: [
		{ symbol: "MON", name: "Monad", address: NATIVE, decimals: 18, price: 0.01 },
		{
			symbol: "WMON",
			name: "Wrapped MON",
			address: "0x3bd359c1119da7da1d913d1c4d2b7c461115433a",
			decimals: 18,
			price: 0.01,
		},
		// A symbol with a dot in it, which rule names also use as a separator.
		{
			symbol: "BTC.b",
			name: "Bitcoin",
			address: "0x0555e30da8f98308edb960aa94c0db47230d2b9c",
			decimals: 8,
			price: 80_000,
		},
	],
};

/** What a node answers when it read the request and says no. */
export class RpcFailure extends Error {
	constructor(
		readonly code: number,
		message: string,
		readonly data?: Hex
	) {
		super(message);
	}
}

interface Call {
	from?: Address;
	to: Address;
	data?: Hex;
	value?: Hex;
}

type RpcHandler = (
	params: unknown[],
	chain: ChainName,
	next: () => unknown,
	/** Which endpoint was asked. */
	host: string
) => unknown;

/** The last two are the wallet's doing: the same again at a higher fee, or nothing in its place. */
type Outcome = "success" | "reverted" | "pending" | "sped-up" | "cancelled";

/** The hash of what a wallet put in a transaction's place. */
export const replacementOf = (hash: Hash): Hash => keccak256(hash);

interface RouteQuery {
	chain: ChainName;
	tokenIn: FakeToken;
	tokenOut: FakeToken;
	amount: bigint;
	slippage: number;
	destination: string;
}

const MULTICALL = "0xca11bde05977b3631167028862be2a173976ca11";
const TRANSFER = toEventSelector("Transfer(address,address,uint256)");
const lower = (text: string) => text.toLowerCase();

/**
 * The outside world in memory: every chain's JSON-RPC endpoints and the Fibrous
 * API, behind the global fetch.
 *
 * The real clients run against it, so a test can say what was signed and sent
 * rather than which function called which. It plays just enough of a chain to
 * matter: nonces count up, an approval shows up in the allowance, a swap leaves
 * a Transfer event.
 */
export class FakeNetwork {
	/** Every transaction it accepted, read back from the signed bytes. */
	readonly sent: SentTransaction[] = [];
	/** Every request, as "rpc eth_call" or "GET /base/tokens". */
	readonly requests: string[] = [];
	/** Hosts that do not answer. */
	readonly down = new Set<string>();
	/** Extra RPC hosts, and the chain each one claims to serve. */
	readonly hosts = new Map<string, ChainName>();
	readonly tokens = structuredClone(TOKENS);
	/** What the tokens' contracts say of themselves. `tokens` is only what Fibrous serves. */
	readonly contracts = structuredClone(TOKENS);

	/** Percent of its value a quoted swap loses. */
	impact = 0;
	gasPrice = 1_000_000n;
	gasUsed = 100_000n;
	native = 10n ** 19n;
	outcome: (tx: SentTransaction) => Outcome = () => "success";
	/** Tampers with a route before it is served. */
	onRoute: (response: ReturnType<FakeNetwork["routeFor"]>) => unknown = (response) => response;

	readonly #handlers = new Map<string, RpcHandler>();
	readonly #allowances = new Map<string, bigint>();
	readonly #balances = new Map<string, bigint>();

	install(): this {
		vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) =>
			this.#fetch(new Request(input, init))
		);
		return this;
	}

	/** Replaces the answer to one JSON-RPC method. `next` gives the usual one. */
	on(method: string, handler: RpcHandler): this {
		this.#handlers.set(method, handler);
		return this;
	}

	token(chain: ChainName, symbol: string): FakeToken {
		return this.tokens[chain].find((t) => t.symbol === symbol)!;
	}

	hold(chain: ChainName, symbol: string, owner: Address, units: bigint): this {
		const { address } = this.token(chain, symbol);
		this.#balances.set(lower(`${chain}:${address}:${owner}`), units);
		return this;
	}

	allow(
		chain: ChainName,
		symbol: string,
		owner: Address,
		spender: "router" | "aave" | Address,
		units: bigint
	): this {
		const known = { router: SUPPORTED_CHAINS[chain].routerAddress, aave: AAVE_V3_POOL };
		const address = spender === "router" || spender === "aave" ? known[spender] : spender;
		const token = this.token(chain, symbol).address;
		this.#allowances.set(lower(`${chain}:${token}:${owner}:${address}`), units);
		return this;
	}

	async #fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (this.down.has(url.host)) throw new TypeError("fetch failed");

		const chain = this.#chainOf(url);
		if (chain) return this.#rpc(chain, (await request.json()) as RpcRequest, url.host);

		const [, network = "", ...path] = url.pathname.split("/");
		const served = CHAIN_NAMES.find((name) => name === network);
		if (!served) return new Response("not found", { status: 404 });
		const what = path.join("/");
		this.requests.push(`${request.method} /${network}/${what}`);
		switch (what) {
			case "tokens":
				return Response.json(this.tokens[served]);
			case "protocols":
				return Response.json([{ protocol: 5, display_name: "Uniswap V3" }]);
			case "v2/healthcheck":
				return Response.json({ message: "alive" });
			case "balances": {
				const { walletAddress } = (await request.json()) as { walletAddress: string };
				return Response.json(
					this.tokens[served].map(({ address, decimals }) => ({
						token: { address },
						balance: String(
							Number(
								this.#balances.get(
									lower(`${served}:${address}:${walletAddress}`)
								) ?? 0n
							) /
								10 ** decimals
						),
					}))
				);
			}
			case "v2/routeAndCallData": {
				const query = url.searchParams;
				const find = (key: string) =>
					this.tokens[served].find((t) => lower(t.address) === lower(query.get(key)!))!;
				return Response.json(
					this.onRoute(
						this.routeFor({
							chain: served,
							tokenIn: find("tokenInAddress"),
							tokenOut: find("tokenOutAddress"),
							amount: BigInt(query.get("amount")!),
							slippage: Number(query.get("slippage")),
							destination: query.get("destination")!,
						})
					)
				);
			}
			default:
				return new Response("not found", { status: 404 });
		}
	}

	/** An honest response, at the tokens' prices less `impact`. */
	routeFor({ chain, tokenIn, tokenOut, amount, slippage, destination }: RouteQuery) {
		const { nativeTokenAddress, wrappedNativeAddress, routerAddress } = SUPPORTED_CHAINS[chain];
		const micro = (n: number) => BigInt(Math.round(n * 1_000_000));
		const out =
			(amount *
				micro(tokenIn.price ?? 1) *
				10n ** BigInt(tokenOut.decimals) *
				micro(100 - this.impact)) /
			(micro(tokenOut.price ?? 1) * 10n ** BigInt(tokenIn.decimals) * micro(100));
		// The API rounds its floor up.
		const floor = (out * micro(100 - slippage) + micro(100) - 1n) / micro(100);
		const carried = ({ address }: FakeToken) =>
			address === nativeTokenAddress ? wrappedNativeAddress : address;
		const [token_in, token_out] = [carried(tokenIn), carried(tokenOut)];
		return {
			route: {
				success: true,
				inputToken: { ...tokenIn, price: tokenIn.price ?? null },
				outputToken: { ...tokenOut, price: tokenOut.price ?? null },
				inputAmount: amount.toString(),
				outputAmount: out.toString(),
			},
			calldata: {
				route: {
					token_in,
					token_out,
					amount_in: amount.toString(),
					amount_out: out.toString(),
					min_received: floor.toString(),
					destination,
					swap_type:
						tokenIn.address === nativeTokenAddress
							? 0
							: tokenOut.address === nativeTokenAddress
								? 1
								: 2,
				},
				swap_parameters: [
					{
						token_in,
						token_out,
						rate: "1000000",
						protocol_id: "5",
						pool_address: "0xd0b53d9277642d899df5c87a3966a349a798f224",
						swap_type: 2,
						extra_data: "0x",
					},
				],
			},
			router_address: routerAddress as string,
		};
	}

	#chainOf(url: URL): ChainName | undefined {
		return (
			this.hosts.get(url.host) ??
			CHAIN_NAMES.find((name) =>
				SUPPORTED_CHAINS[name].rpcUrls.some((rpc) => new URL(rpc).host === url.host)
			)
		);
	}

	async #rpc(
		chain: ChainName,
		{ id, method, params = [] }: RpcRequest,
		host: string
	): Promise<Response> {
		this.requests.push(`rpc ${method}`);
		const usual = () => this.#answer(chain, method, params);
		const handler = this.#handlers.get(method);
		try {
			const result = await (handler ? handler(params, chain, usual, host) : usual());
			return Response.json({ jsonrpc: "2.0", id, result: result ?? null });
		} catch (error) {
			if (!(error instanceof RpcFailure)) throw error;
			const { code, message, data } = error;
			return Response.json({ jsonrpc: "2.0", id, error: { code, message, data } });
		}
	}

	#answer(chain: ChainName, method: string, params: unknown[]): unknown {
		switch (method) {
			case "eth_chainId":
				return numberToHex(SUPPORTED_CHAINS[chain].id);
			case "eth_blockNumber":
				return numberToHex(this.sent.length + 1);
			case "eth_getBlockByNumber":
				return {
					number: numberToHex(this.sent.length + 1),
					timestamp: numberToHex(Math.floor(Date.now() / 1000)),
					baseFeePerGas: numberToHex(this.gasPrice),
					// The hashes alone would be of no use to anyone here.
					transactions: params[1]
						? this.sent.flatMap((tx) => this.#replacement(tx) ?? []).map(asRpc)
						: [],
				};
			case "eth_gasPrice":
			case "eth_maxPriorityFeePerGas":
				return numberToHex(this.gasPrice);
			case "eth_getBalance":
				return numberToHex(this.native);
			case "eth_estimateGas":
				return numberToHex(this.gasUsed);
			case "eth_getTransactionCount": {
				const from = lower(params[0] as string);
				return numberToHex(
					this.sent.filter((tx) => tx.chain === chain && lower(tx.from) === from).length
				);
			}
			case "eth_call":
				return this.#call(chain, params[0] as Call);
			case "eth_sendRawTransaction":
				return this.accept(chain, params[0] as TransactionSerializedEIP1559);
			case "eth_getTransactionReceipt":
				return this.#receipt(params[0] as Hash);
			case "eth_getTransactionByHash": {
				const tx = this.sent.find(({ hash }) => hash === params[0]);
				return tx && asRpc(tx);
			}
			default:
				throw new RpcFailure(-32601, `the method ${method} does not exist`);
		}
	}

	/** Takes signed bytes in, as a node does. Exposed for a reply that gets lost. */
	async accept(chain: ChainName, raw: TransactionSerializedEIP1559): Promise<Hash> {
		const hash = keccak256(raw);
		if (this.sent.some((tx) => tx.hash === hash)) {
			throw new RpcFailure(-32000, "already known");
		}
		const tx = parseTransaction(raw);
		const sent: SentTransaction = {
			chain,
			chainId: tx.chainId,
			from: await recoverTransactionAddress({ serializedTransaction: raw }),
			to: tx.to!,
			value: tx.value ?? 0n,
			data: tx.data ?? "0x",
			nonce: tx.nonce ?? 0,
			gas: tx.gas ?? 0n,
			maxFeePerGas: tx.maxFeePerGas ?? 0n,
			hash,
		};
		this.sent.push(sent);
		if (["success", "sped-up"].includes(this.outcome(sent))) this.#apply(sent);
		return hash;
	}

	#replacement(tx: SentTransaction): SentTransaction | undefined {
		const outcome = this.outcome(tx);
		const hash = replacementOf(tx.hash);
		if (outcome === "sped-up") return { ...tx, hash };
		if (outcome === "cancelled") return { ...tx, hash, to: tx.from, value: 0n, data: "0x" };
		return undefined;
	}

	#apply({ chain, from, to, data }: SentTransaction): void {
		const call = decodeToken(data);
		if (call?.functionName === "approve") {
			this.#allowances.set(lower(`${chain}:${to}:${from}:${call.args[0]}`), call.args[1]);
		}
		const route = this.#swapOf(chain, to, data);
		if (route) {
			const key = lower(`${chain}:${route.token_in}:${from}:${to}`);
			const left = (this.#allowances.get(key) ?? 0n) - route.amount_in;
			this.#allowances.set(key, left > 0n ? left : 0n);
		}
	}

	#swapOf(chain: ChainName, to: Address, data: Hex) {
		const { routerAddress, routerAbi } = SUPPORTED_CHAINS[chain];
		if (lower(to) !== lower(routerAddress)) return undefined;
		const call = decodeFunctionData({ abi: routerAbi, data });
		return call.functionName === "swap" ? call.args[0] : undefined;
	}

	#call(chain: ChainName, { to, data = "0x" }: Call): Hex {
		if (lower(to) === MULTICALL) {
			const call = decodeFunctionData({ abi: multicall3Abi, data });
			if (call.functionName !== "aggregate3") throw new RpcFailure(3, "execution reverted");
			return encodeFunctionResult({
				abi: multicall3Abi,
				functionName: "aggregate3",
				result: call.args[0].map(({ target, callData }) => {
					try {
						const returnData = this.#call(chain, { to: target, data: callData });
						return { success: true, returnData };
					} catch {
						return { success: false, returnData: "0x" as Hex };
					}
				}),
			});
		}
		const call = decodeToken(data);
		if (call?.functionName === "allowance" || call?.functionName === "balanceOf") {
			const key = lower([chain, to, ...call.args].join(":"));
			const book = call.functionName === "allowance" ? this.#allowances : this.#balances;
			return encodeFunctionResult({
				abi: erc20Abi,
				functionName: call.functionName,
				result: book.get(key) ?? 0n,
			});
		}
		if (call?.functionName === "decimals" || call?.functionName === "symbol") {
			// One that a test added to the list is taken at its word.
			const contract = [...this.contracts[chain], ...this.tokens[chain]].find(
				({ address }) => address !== NATIVE && lower(address) === lower(to)
			);
			// As at any address without a contract.
			if (!contract) return "0x";
			return call.functionName === "decimals"
				? encodeFunctionResult({
						abi: erc20Abi,
						functionName: "decimals",
						result: contract.decimals,
					})
				: encodeFunctionResult({
						abi: erc20Abi,
						functionName: "symbol",
						result: contract.symbol,
					});
		}
		throw new RpcFailure(3, "execution reverted");
	}

	#receipt(hash: Hash): unknown {
		const index = this.sent.findIndex((tx) =>
			[tx.hash, this.#replacement(tx)?.hash].includes(hash)
		);
		const tx = this.sent[index];
		if (!tx || this.outcome(tx) === "pending") return null;
		// Only what took its place ever lands.
		if (tx.hash === hash && this.#replacement(tx)) return null;
		const block = numberToHex(index + 1);
		const place = { blockNumber: block, blockHash: hash, transactionHash: hash };
		return {
			...place,
			transactionIndex: "0x0",
			from: tx.from,
			to: tx.to,
			status: this.outcome(tx) === "reverted" ? "0x0" : "0x1",
			gasUsed: numberToHex(tx.gas / 2n),
			cumulativeGasUsed: numberToHex(tx.gas / 2n),
			effectiveGasPrice: numberToHex(this.gasPrice),
			type: "0x2",
			logs: this.#swapEvents(tx).map((log) => ({
				...log,
				...place,
				transactionIndex: "0x0",
				logIndex: "0x0",
				removed: false,
			})),
		};
	}

	/** The output token's Transfer to the wallet, for exactly what was quoted. */
	#swapEvents({ chain, from, to, data }: SentTransaction) {
		const route = this.#swapOf(chain, to, data);
		if (!route) return [];
		return [
			{
				address: route.token_out,
				topics: [TRANSFER, pad(to), pad(from)],
				data: encodeAbiParameters([{ type: "uint256" }], [route.amount_out]),
			},
		];
	}
}

interface RpcRequest {
	id: number;
	method: string;
	params?: unknown[];
}

function decodeToken(data: Hex) {
	try {
		return decodeFunctionData({ abi: erc20Abi, data });
	} catch {
		return null;
	}
}

/** A transaction as a node describes one that is in no block yet. */
const asRpc = (tx: SentTransaction) => ({
	...tx,
	value: numberToHex(tx.value),
	nonce: numberToHex(tx.nonce),
	gas: numberToHex(tx.gas),
	maxFeePerGas: numberToHex(tx.maxFeePerGas),
	maxPriorityFeePerGas: numberToHex(tx.maxFeePerGas),
	blockNumber: null,
	type: "0x2",
	input: tx.data,
});
