import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData, erc20Abi, maxUint256, parseEther, type Address } from "viem";
import { ErrorCode } from "../../lib/errors.js";
import { FakeNetwork, RpcFailure, type SentTransaction } from "../../testing/network.js";
import { FRIEND, importFreshKey, resetMachine } from "../../testing/wallet.js";
import { SUPPORTED_CHAINS } from "../chain/constants.js";
import { savePolicy } from "../policy/store.js";
import { executeSwap, type SwapProgress, type SwapRequest } from "./swap.js";

const { routerAddress, routerAbi, wrappedNativeAddress } = SUPPORTED_CHAINS.base;
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

let network: FakeNetwork;
let wallet: Address;

beforeEach(() => {
	resetMachine();
	wallet = importFreshKey();
	network = new FakeNetwork()
		.install()
		.hold("base", "USDC", wallet, 1_000_000_000n)
		.hold("base", "WETH", wallet, parseEther("5"));
});

afterEach(() => void vi.useRealTimers());

const swap = (request: Partial<SwapRequest> = {}) =>
	executeSwap({ amount: "100", from: "USDC", to: "DAI", chain: "base", ...request });

function routeOf(tx: SentTransaction) {
	const { functionName, args } = decodeFunctionData({ abi: routerAbi, data: tx.data });
	if (functionName !== "swap") throw new Error(`the router was asked for ${functionName}`);
	return args[0];
}
const approvalOf = (tx: SentTransaction) => decodeFunctionData({ abi: erc20Abi, data: tx.data });

describe("a swap of a token", () => {
	it("approves the router for exactly the amount, then swaps to the wallet", async () => {
		const outcome = await swap();

		const [approval, trade] = network.sent;
		expect(approval!.to).toBe(network.token("base", "USDC").address);
		expect(approvalOf(approval!)).toMatchObject({
			functionName: "approve",
			args: [expect.stringMatching(new RegExp(routerAddress, "i")), 100_000_000n],
		});
		expect(trade).toMatchObject({ to: routerAddress, value: 0n });
		expect(routeOf(trade!)).toMatchObject({
			amount_in: 100_000_000n,
			destination: wallet,
			// 100 DAI less the default 0.5%.
			min_received: parseEther("99.5"),
		});
		expect(outcome).toMatchObject({
			hash: trade!.hash,
			amountOut: "100",
			minReceived: "99.5",
			priceImpact: 0,
		});
	});

	it("skips the approval when the router may already take that much", async () => {
		network.allow("base", "USDC", wallet, "router", 100_000_000n);

		await swap();

		expect(network.sent.map((tx) => tx.to)).toEqual([routerAddress]);
	});

	it("approves everything only when told to", async () => {
		await swap({ approveMax: true });

		expect(approvalOf(network.sent[0]!).args?.[1]).toBe(maxUint256);
	});

	// An approval that is out costs gas and leaves the router with a claim, for a
	// swap that was never going to happen.
	it.each([
		["the wallet does not have the amount", "2000", {}, ErrorCode.INSUFFICIENT_FUNDS],
		["the policy refuses the swap", "100", { maxSlippage: "0.1" }, ErrorCode.POLICY_BLOCKED],
		[
			"a 24-hour limit does not cover it",
			"100",
			{ dailyToken: { base: { [USDC]: { symbol: "USDC", decimals: 6, amount: "50" } } } },
			ErrorCode.POLICY_BLOCKED,
		],
	])("sends no approval when %s", async (_why, amount, policy, code) => {
		savePolicy(policy);

		await expect(swap({ amount })).rejects.toMatchObject({ code });
		expect(network.sent).toEqual([]);
	});

	it("stops at an approval that reverted", async () => {
		network.outcome = () => "reverted";

		await expect(swap()).rejects.toMatchObject({ code: ErrorCode.TX_REVERTED });
		expect(network.sent).toHaveLength(1);
	});

	it("stops between the two transactions when the caller has gone", async () => {
		const caller = new AbortController();
		const onProgress = ({ stage }: SwapProgress) => {
			if (stage === "approved") caller.abort();
		};

		await expect(swap({ signal: caller.signal, onProgress })).rejects.toMatchObject({
			code: ErrorCode.CANCELLED,
		});
		expect(network.sent).toHaveLength(1);
	});

	// The hash in the error is the approval's. Once that confirmed, the swap was
	// reported as done, and it had never been signed.
	it("says that it is the approval nobody knows the outcome of", async () => {
		network.on("eth_sendRawTransaction", async (_params, _chain, next) => {
			// The next endpoint has it already, and does not get to say so either.
			await Promise.resolve(next()).catch(() => {});
			throw new RpcFailure(-32603, "upstream timed out");
		});
		network.on("eth_getTransactionByHash", () => null);
		network.on("eth_getTransactionReceipt", () => null);

		const error = await swap().catch((e: unknown) => e);

		const { hash } = network.sent[0]!;
		expect(error).toMatchObject({
			code: ErrorCode.TX_UNCONFIRMED,
			message: expect.stringMatching(
				/^Approval transaction 0x.*the swap after it was not signed/
			),
			details: { txHash: hash, approval: { txHash: hash, status: "unknown" } },
		});
		expect(network.sent).toHaveLength(1);
	}, 15_000);

	it("says that the approval is out when only the swap failed", async () => {
		const onProgress = ({ stage }: SwapProgress) => {
			if (stage === "approved") network.down.add("api.fibrous.finance");
		};

		const error = await swap({ onProgress }).catch((e: unknown) => e);

		expect(error).toMatchObject({
			code: ErrorCode.FIBROUS_ERROR,
			message: expect.stringMatching(/approval before it went through.*fibx revoke 0x/),
			details: { approval: { txHash: network.sent[0]!.hash, status: "confirmed" } },
		});
	}, 20_000);

	// Each approves exactly its own amount: at once, the second approval replaced
	// the first, and one of the swaps found itself short.
	it("waits for another one of the same wallet", async () => {
		await Promise.all([swap({ amount: "100" }), swap({ amount: "30", to: "WETH" })]);

		expect(network.sent.map((tx) => tx.to === routerAddress)).toEqual([
			false,
			true,
			false,
			true,
		]);
	});
});

describe("the wallet the caller expects to pay", () => {
	it("is the one that signs, however its address is written", async () => {
		await expect(swap({ wallet: wallet.toLowerCase() })).resolves.toMatchObject({
			simulated: false,
		});
	});

	// Two cards are open, and the wallet was changed on the other one.
	it("is named in the refusal when another one signs", async () => {
		await expect(swap({ wallet: FRIEND, simulate: true })).rejects.toMatchObject({
			code: ErrorCode.WALLET_ERROR,
			details: { walletAddress: wallet },
		});
		await expect(swap({ wallet: FRIEND })).rejects.toThrow();
		expect(network.sent).toEqual([]);
	});
});

describe("a swap of the native coin", () => {
	it("carries the amount as value and needs no approval", async () => {
		await swap({ from: "ETH", to: "USDC", amount: "0.5" });

		expect(network.sent).toHaveLength(1);
		expect(network.sent[0]).toMatchObject({ to: routerAddress, value: parseEther("0.5") });
	});
});

describe("wrapping and unwrapping", () => {
	it.each([
		["ETH", "WETH", parseEther("1")],
		["WETH", "ETH", 0n],
	])("%s to %s goes straight to the wrapped-token contract", async (from, to, value) => {
		const outcome = await swap({ from, to, amount: "1" });

		expect(network.sent).toEqual([
			expect.objectContaining({ to: wrappedNativeAddress, value }),
		]);
		expect(outcome).toMatchObject({ amountOut: "1", minReceived: "1", priceImpact: 0 });
		expect(network.requests.filter((r) => r.includes("routeAndCallData"))).toEqual([]);
	});

	// swap_tokens answered success for a simulated wrap without asking the chain
	// anything, so one the wallet could not afford "simulated" fine.
	it("is simulated on the chain, not assumed", async () => {
		network.on("eth_estimateGas", () => {
			throw new RpcFailure(-32000, "insufficient funds for gas * price + value");
		});

		await expect(swap({ from: "ETH", to: "WETH", simulate: true })).rejects.toMatchObject({
			code: ErrorCode.INSUFFICIENT_FUNDS,
		});
	});
});

describe("the floor the caller agreed to", () => {
	it("is signed even when the slippage would allow less", async () => {
		await swap({ minReceived: "99.9", slippage: 5 });

		expect(routeOf(network.sent[1]!).min_received).toBe(parseEther("99.9"));
	});

	it("does not lower the one the slippage gives", async () => {
		await swap({ minReceived: "50" });

		expect(routeOf(network.sent[1]!).min_received).toBe(parseEther("99.5"));
	});

	// One HyperEVM route in six. The router pays up to the higher amount, so that
	// one is signed, and the policy measures slippage from it.
	it("follows a route that names more to the router than it quotes", async () => {
		savePolicy({ maxSlippage: "0.5" });
		network.onRoute = (response) => {
			response.calldata.route.amount_out = parseEther("100.1").toString();
			return response;
		};

		await swap();

		expect(routeOf(network.sent[1]!)).toMatchObject({
			amount_out: parseEther("100.1"),
			min_received: parseEther("99.5995"),
		});
	});

	it("stops the swap before anything is signed when the price fell below it", async () => {
		network.impact = 2;

		await expect(swap({ minReceived: "99.5" })).rejects.toMatchObject({
			code: ErrorCode.PRICE_MOVED,
			details: { amountOut: "98", minReceived: "99.5" },
		});
		expect(network.sent).toEqual([]);
	});

	// An approval can wait minutes for a phone. The swap that follows used to be
	// signed at whatever the price had become.
	it("still holds after the approval, against a price that moved meanwhile", async () => {
		const onProgress = ({ stage }: SwapProgress) => {
			if (stage === "approval-sent") network.impact = 3;
		};

		await expect(swap({ onProgress })).rejects.toMatchObject({ code: ErrorCode.PRICE_MOVED });
		expect(network.sent).toHaveLength(1);
	});

	it("comes with a fresh route after the approval", async () => {
		const onProgress = ({ stage }: SwapProgress) => {
			if (stage === "approval-sent") network.impact = -1; // better than quoted
		};

		await swap({ onProgress });

		expect(routeOf(network.sent[1]!).amount_out).toBe(parseEther("101"));
	});
});

describe("a bad price", () => {
	it("stops the swap and says what it would cost", async () => {
		network.impact = 18.18;

		await expect(swap()).rejects.toMatchObject({
			code: ErrorCode.PRICE_IMPACT,
			details: { priceImpact: expect.closeTo(18.18, 2) },
			message: expect.stringContaining("18.2%"),
		});
		expect(network.sent).toEqual([]);
	});

	it("goes through once the caller has accepted that much", async () => {
		network.impact = 18.18;

		await expect(swap({ maxPriceImpact: 19 })).resolves.toMatchObject({ simulated: false });
	});

	it("is not accepted by a limit below it", async () => {
		network.impact = 18.18;

		await expect(swap({ maxPriceImpact: 18 })).rejects.toMatchObject({
			code: ErrorCode.PRICE_IMPACT,
		});
	});

	// An unknown price is the same as not having looked.
	it("is assumed where nobody has a price", async () => {
		network.token("base", "DAI").price = undefined;

		await expect(swap()).rejects.toMatchObject({
			code: ErrorCode.PRICE_IMPACT,
			details: { priceImpact: null },
		});
		await expect(swap({ maxPriceImpact: 100 })).resolves.toMatchObject({ priceImpact: null });
	});

	// The route response names prices of its own, so one that quotes a bad
	// output can also claim prices that make it look fair.
	it("is seen through a route that vouches for itself", async () => {
		network.impact = 50;
		network.onRoute = (response) => {
			response.route.outputToken.price = 2;
			return response;
		};

		await expect(swap()).rejects.toMatchObject({ code: ErrorCode.PRICE_IMPACT });
	});

	it("cannot be passed off as dust by the route's own price", async () => {
		network.impact = 90;
		network.onRoute = (response) => {
			response.route.inputToken.price = 1e-9;
			return response;
		};

		await expect(swap()).rejects.toMatchObject({ code: ErrorCode.PRICE_IMPACT });
	});

	// The route's own prices are all there is then, and it would vouch for itself.
	it("is assumed while the token list has no fresh prices", async () => {
		await swap({ amount: "1" });
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10 * 60_000 });
		network.down.add("graph.fibrous.finance");
		network.sent.length = 0;

		await expect(swap()).rejects.toMatchObject({
			code: ErrorCode.PRICE_IMPACT,
			details: { priceImpact: null },
		});
		expect(network.sent).toEqual([]);
	});

	it("does not matter on a dollar's worth of dust", async () => {
		network.impact = 40;

		await expect(swap({ amount: "0.5" })).resolves.toMatchObject({ simulated: false });
	});
});

describe("what is refused before anything is asked of the network", () => {
	it.each([0, 50.5, Number.NaN])("a slippage of %s", async (slippage) => {
		await expect(swap({ slippage })).rejects.toMatchObject({
			code: ErrorCode.VALIDATION_ERROR,
		});
		expect(network.requests).toEqual([]);
	});

	it("an amount with a decimal comma, which used to trade ten times as much", async () => {
		await expect(swap({ amount: "1,5" })).rejects.toMatchObject({
			code: ErrorCode.INVALID_AMOUNT,
		});
	});

	it("more decimals than the token has", async () => {
		await expect(swap({ amount: "1.0000005" })).rejects.toMatchObject({
			code: ErrorCode.INVALID_AMOUNT,
		});
	});
});

describe("a swap from a token to itself", () => {
	it.each(["usdc", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"])(
		"is refused as %s",
		async (to) => {
			await expect(swap({ to })).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
			expect(network.sent).toEqual([]);
		}
	);
});

describe("a simulated swap", () => {
	it("prices one that needs no approval", async () => {
		network.allow("base", "USDC", wallet, "router", 100_000_000n);

		await expect(swap({ simulate: true })).resolves.toMatchObject({
			simulated: true,
			requiresApproval: false,
			ran: true,
			gas: 100_000n,
			feeWei: 100_000n * network.gasPrice,
		});
		expect(network.sent).toEqual([]);
	});

	it("runs the approval and the swap together where the endpoint can", async () => {
		network.on("eth_simulateV1", ([request]) => {
			const [block] = (request as { blockStateCalls: { calls: unknown[] }[] })
				.blockStateCalls;
			const ran = { status: "0x1", returnData: "0x", gasUsed: "0xc350", logs: [] };
			return [{ calls: block!.calls.map(() => ran) }];
		});

		await expect(swap({ simulate: true })).resolves.toMatchObject({
			requiresApproval: true,
			gas: 100_000n,
		});
	});

	// Leaving the number out is honest; an estimate of the swap alone would
	// revert, and a made-up one would be believed.
	it("leaves the gas out where it cannot be known", async () => {
		const outcome = await swap({ simulate: true });

		expect(outcome).toMatchObject({ requiresApproval: true, simulated: true, ran: false });
		expect(outcome).not.toHaveProperty("gas");
	});

	// Monad's endpoints cannot run it, and an empty wallet's swap "succeeded".
	it("still checks the balance there", async () => {
		await expect(swap({ amount: "2000", simulate: true })).rejects.toMatchObject({
			code: ErrorCode.INSUFFICIENT_FUNDS,
			details: { held: "1000", needed: "2000" },
		});
	});

	// One fee for both was held against the limit for one.
	it("holds each transaction's fee to the limit, not their sum", async () => {
		savePolicy({ maxFee: { base: "0.0000003" } });
		network.on("eth_simulateV1", ([request]) => {
			const [block] = (request as { blockStateCalls: { calls: unknown[] }[] })
				.blockStateCalls;
			const ran = { status: "0x1", returnData: "0x", gasUsed: "0x11170", logs: [] };
			return [{ calls: block!.calls.map(() => ran) }];
		});
		network.gasUsed = 70_000n;

		await expect(swap({ simulate: true })).resolves.toMatchObject({ gas: 140_000n });
		await expect(swap()).resolves.toMatchObject({ simulated: false });
	});

	it("reports what the policy would refuse", async () => {
		savePolicy({ maxValue: { base: "0.1" } });

		await expect(
			swap({ from: "ETH", to: "USDC", amount: "1", simulate: true })
		).rejects.toMatchObject({ code: ErrorCode.POLICY_BLOCKED });
	});
});

describe("a route response that is not the swap that was asked for", () => {
	it("is refused before the approval", async () => {
		network.onRoute = (response) => {
			response.router_address = "0x9999999999999999999999999999999999999999";
			return response;
		};

		await expect(swap()).rejects.toMatchObject({ code: ErrorCode.ROUTE_REJECTED });
		expect(network.sent).toEqual([]);
	});
});
