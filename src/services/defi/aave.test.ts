import { beforeEach, describe, expect, it } from "vitest";
import { parseEther, parseUnits, type Address } from "viem";
import { setTimeout as sleep } from "node:timers/promises";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { FakeNetwork, RpcFailure } from "../../testing/network.js";
import { importFreshKey, resetMachine } from "../../testing/wallet.js";
import { SUPPORTED_CHAINS } from "../chain/constants.js";
import { savePolicy } from "../policy/store.js";
import { executeAave, type AaveAction, type AaveProgress, type AaveRequest } from "./aave.js";
import { AAVE_V3_POOL } from "./constants.js";
import { callOf, FakeAave, IMPOSTOR } from "../../testing/aave.js";

const WETH = SUPPORTED_CHAINS.base.wrappedNativeAddress;

let network: FakeNetwork;
let aave: FakeAave;
let wallet: Address;

beforeEach(() => {
	resetMachine();
	wallet = importFreshKey();
	network = new FakeNetwork().install();
	aave = new FakeAave(network, wallet);
});

const run = (action: AaveAction, amount: string, token: string, rest: Partial<AaveRequest> = {}) =>
	executeAave({ action, amount, token, ...rest });

/** The arguments of the nth transaction that was signed. */
const signed = (n: number) => {
	const { to, data } = network.sent[n]!;
	return callOf(to, data).args;
};

async function failureOf(work: Promise<unknown>): Promise<FibxError> {
	const error = await work.then(
		() => new Error("it went through"),
		(reason: unknown) => reason
	);
	if (error instanceof FibxError) return error;
	throw error;
}

/** Does something once a step has been broadcast, before the next is asked for. */
const once =
	(step: string, act: () => void) =>
	(event: AaveProgress): void => {
		if (event.stage === "sent" && event.step === step) act();
	};

describe("supply", () => {
	it("wraps only the missing WETH, approves exactly the amount, then supplies", async () => {
		aave.hold("WETH", "0.3");

		const outcome = await run("supply", "1", "ETH");

		expect(aave.actions).toEqual(["deposit", "approve", "supply"]);
		expect(network.sent[0]).toMatchObject({ to: WETH, value: parseEther("0.7") });
		expect(signed(1)).toEqual([AAVE_V3_POOL, parseEther("1")]);
		expect(signed(2)).toEqual([WETH, parseEther("1"), wallet, 0]);
		expect(aave.market("WETH")).toMatchObject({ supplied: parseEther("1"), held: 0n });
		expect(outcome).toMatchObject({
			symbol: "WETH",
			amount: "1",
			wrapped: "0.7",
			hash: network.sent[2]!.hash,
			steps: [
				{ step: "wrap", hash: network.sent[0]!.hash },
				{ step: "approve", hash: network.sent[1]!.hash },
				{ step: "supply", hash: network.sent[2]!.hash },
			],
		});
	});

	it("approves nothing the pool may already take", async () => {
		aave.hold("USDC", "100").market("USDC").allowance = parseUnits("100", 6);

		await run("supply", "100", "USDC");

		expect(aave.actions).toEqual(["supply"]);
	});

	// Both of these used to sign an approval first and fail afterwards.
	it("signs nothing for a market that is full", async () => {
		const market = aave.hold("USDC", "100").market("USDC");
		market.supplyCap = 1_000_000;

		const error = await failureOf(run("supply", "100", "USDC"));

		expect(error).toMatchObject({
			code: ErrorCode.SIMULATION_FAILED,
			message: "This market is at its supply cap.",
		});
		expect(network.sent).toEqual([]);
	});

	it("signs nothing for a token Aave has no market for", async () => {
		const error = await failureOf(run("supply", "1", "DAI"));

		expect(error.code).toBe(ErrorCode.TOKEN_NOT_SUPPORTED);
		expect(error.message).toContain("WETH, USDC, cbBTC, cbETH, GHO");
		expect(network.sent).toEqual([]);
	});

	it("signs nothing the wallet cannot pay for", async () => {
		aave.hold("USDC", "60");

		await expect(run("supply", "100", "USDC")).rejects.toMatchObject({
			code: ErrorCode.INSUFFICIENT_FUNDS,
			message: "This takes 100 USDC, and the wallet has 60 USDC.",
		});
		expect(network.sent).toEqual([]);
	});

	it("refuses an amount it would have to round", async () => {
		aave.hold("USDC", "10");

		await expect(run("supply", "1.9999999", "USDC")).rejects.toMatchObject({
			code: ErrorCode.INVALID_AMOUNT,
		});
	});

	// With exactly 1 ETH, the wrap went out and left nothing to pay for the rest.
	it("does not wrap the ETH its own gas needs", async () => {
		aave.native = parseEther("1");

		const error = await failureOf(run("supply", "1", "ETH"));

		expect(error.code).toBe(ErrorCode.INSUFFICIENT_FUNDS);
		expect(error.message).toMatch(/ETH for gas on top of the 1 ETH to wrap/);
		expect(network.sent).toEqual([]);

		aave.native = parseEther("1.0001");
		await expect(run("supply", "1", "ETH")).resolves.toMatchObject({ wrapped: "1" });
	});
});

describe("an RPC that lies", () => {
	// getPool() used to choose the spender: supply 1000 USDC signed an approval
	// of 1000 USDC to whoever ran the endpoint.
	it("does not get to choose who is approved", async () => {
		aave.hold("USDC", "1000");

		await run("supply", "1000", "USDC");

		expect(signed(0)).toEqual([AAVE_V3_POOL, parseUnits("1000", 6)]);
		expect(network.sent[1]!.to).toBe(AAVE_V3_POOL.toLowerCase());
		const named = new RegExp(IMPOSTOR.slice(2), "i");
		expect(network.sent.some(({ to, data }) => named.test(to + data))).toBe(false);
	});

	// Eight decimals for USDC turned "borrow 100" into 10,000.
	it("does not get to choose the decimals", async () => {
		aave.supply("WETH", "100").market("USDC").decimals = 8;

		const error = await failureOf(run("borrow", "100", "USDC"));

		expect(error.code).toBe(ErrorCode.RPC_ERROR);
		expect(error.message).toContain("gives USDC 8 decimals, and FibX knows it with 6");
		expect(network.sent).toEqual([]);
	});

	it("does not get to call another token USDC", async () => {
		aave.supply("WETH", "100");
		Object.assign(aave.market("USDC"), { symbol: "USD Base Coin" });
		Object.assign(aave.market("cbBTC"), { symbol: "USDC" });

		const error = await failureOf(run("borrow", "1", "USDC"));

		expect(error.code).toBe(ErrorCode.RPC_ERROR);
		expect(error.message).toMatch(/puts USDC at 0xcbB7C0000aB88B.*knows it at 0x833589/i);
		expect(network.sent).toEqual([]);
	});
});

describe("an RPC that renames a market Fibrous does not list", () => {
	// GHO is only on Aave's list, so nothing there spoke against another address
	// for it: "borrow 2 GHO" borrowed 2 cbBTC, 100,000 dollars. FakeNetwork's list
	// has WETH and no cbBTC, so the two are caught by different means.
	it.each([
		["borrow", "cbBTC", /puts GHO at 0xcbb7\w+, and FibX knows it at 0x6bb7/i],
		["supply", "WETH", /calls the token at 0x4200\w+ GHO, and FibX knows it as WETH\./],
	] as const)("does not get to %s %s as GHO", async (action, real, refusal) => {
		aave.supply("WETH", "100");
		aave.market("GHO").symbol = "GONE";
		aave.market(real).symbol = "GHO";

		const error = await failureOf(run(action, "2", "GHO"));

		expect(error.code).toBe(ErrorCode.RPC_ERROR);
		expect(error.message).toMatch(refusal);
		expect(network.sent).toEqual([]);
	});
});

describe("a failure after something has landed", () => {
	it("names every transaction that went through and keeps the reason", async () => {
		const outcome = run("supply", "1", "ETH", {
			// The market fills up while the approval confirms.
			onProgress: once("approve", () => (aave.market("WETH").supplyCap = 1)),
		});

		const error = await failureOf(outcome);

		const [wrap, approve] = network.sent.map(({ hash }) => hash);
		expect(error.code).toBe(ErrorCode.SIMULATION_FAILED);
		expect(error.details).toMatchObject({
			revert: "SupplyCapExceeded",
			completed: [
				{ step: "wrap", hash: wrap },
				{ step: "approve", hash: approve },
			],
		});
		expect(error.message).toBe(
			`This market is at its supply cap. Before that, these went through: wrap 1 ETH (${wrap}), ` +
				`approve 1 WETH (${approve}). Running this again carries on from there.`
		);
	});

	it("carries on from there when it is run again", async () => {
		const full = { onProgress: once("approve", () => (aave.market("WETH").supplyCap = 1)) };
		await failureOf(run("supply", "1", "ETH", full));
		aave.market("WETH").supplyCap = 0;

		await run("supply", "1", "ETH");

		expect(aave.actions).toEqual(["deposit", "approve", "supply"]);
	});

	// It said only "would fail on-chain", and the obvious next move was to
	// withdraw a second time.
	it("says not to withdraw again when only the unwrap failed", async () => {
		aave.supply("WETH", "3");
		network.outcome = ({ to }) => (to.toLowerCase() === WETH ? "reverted" : "success");

		const error = await failureOf(run("withdraw", "1", "ETH"));

		const [withdraw, unwrap] = network.sent.map(({ hash }) => hash);
		expect(error).toMatchObject({
			code: ErrorCode.TX_REVERTED,
			details: { txHash: unwrap, completed: [{ step: "withdraw", hash: withdraw }] },
		});
		expect(error.message).toContain(`withdraw 1 WETH (${withdraw})`);
		expect(error.message).toContain("swap it to ETH rather than withdrawing again");
	});
});

describe("a caller that has gone", () => {
	it("stops before the first signature", async () => {
		aave.hold("USDC", "100");

		await expect(
			run("supply", "100", "USDC", { signal: AbortSignal.abort() })
		).rejects.toMatchObject({ code: ErrorCode.CANCELLED });
		expect(network.sent).toEqual([]);
	});

	it("stops between two signatures and says what is already done", async () => {
		aave.hold("USDC", "100");
		const caller = new AbortController();

		const error = await failureOf(
			run("supply", "100", "USDC", {
				signal: caller.signal,
				onProgress: once("approve", () => caller.abort()),
			})
		);

		expect(error.code).toBe(ErrorCode.CANCELLED);
		expect(error.details).toEqual({
			completed: [{ step: "approve", hash: network.sent[0]!.hash }],
		});
		expect(aave.actions).toEqual(["approve"]);
	});
});

describe("withdraw", () => {
	it("max ETH unwraps what the pool paid out, not the WETH that was there before", async () => {
		const market = aave.supply("WETH", "0.1").hold("WETH", "2").market("WETH");

		const outcome = await run("withdraw", "max", "ETH", {
			// Interest from the read to the block it lands in.
			onProgress: (event) => {
				if (event.stage === "signing" && event.step === "withdraw") market.supplied += 7n;
			},
		});

		const paid = parseEther("0.1") + 7n;
		expect(aave.actions).toEqual(["withdraw", "withdraw"]);
		expect(network.sent[1]!.to).toBe(WETH);
		expect(signed(1)).toEqual([paid]);
		expect(market).toMatchObject({ supplied: 0n, held: parseEther("2") });
		expect(outcome).toMatchObject({
			amount: "0.100000000000000007",
			unwrapped: "0.100000000000000007",
			hash: network.sent[0]!.hash,
			healthFactorAfter: null,
		});
	});

	it("leaves WETH as WETH when that is what was asked for", async () => {
		aave.supply("WETH", "1");

		await run("withdraw", "max", "WETH");

		expect(network.sent).toHaveLength(1);
		expect(aave.market("WETH").held).toBe(parseEther("1"));
	});

	it.each([
		["more than is supplied", "2", "has 1 WETH in Aave, less than the 2 asked for"],
		["from an empty market", "max", "has no USDC in Aave"],
	])("refuses %s", async (_what, amount, message) => {
		aave.supply("WETH", "1");

		const error = await failureOf(run("withdraw", amount, amount === "max" ? "USDC" : "WETH"));

		expect(error.code).toBe(ErrorCode.INSUFFICIENT_FUNDS);
		expect(error.message).toContain(message);
	});

	// Past this the pool reverts without a reason.
	it("says how much is there when the rest of the pool is lent out", async () => {
		const market = aave.supply("USDC", "500").market("USDC");
		market.totalBorrowed = market.totalSupplied - parseUnits("120", 6);

		await expect(run("withdraw", "max", "USDC")).rejects.toMatchObject({
			message: expect.stringContaining("Aave can pay out 120 USDC at the moment"),
			details: { available: "120" },
		});
		expect(network.sent).toEqual([]);
	});
});

describe("repay", () => {
	it("max clears the debt to nothing, whatever interest came on top", async () => {
		const market = aave.owe("USDC", "100").hold("USDC", "150").market("USDC");

		const outcome = await run("repay", "max", "USDC", {
			onProgress: once("approve", () => (market.debt += 900n)),
		});

		expect(market).toMatchObject({ debt: 0n, held: parseUnits("50", 6) - 900n });
		// A ten-thousandth on top of the debt, and no more than that is approved.
		expect(signed(0)).toEqual([AAVE_V3_POOL, 100_010_001n]);
		expect(outcome).toMatchObject({ amount: "100.0009", healthFactorAfter: null });
	});

	// 1.0 owed and 1.0005 held was turned down for not covering the allowance
	// for interest.
	it("max asks for no more than the wallet holds", async () => {
		aave.owe("USDC", "100").hold("USDC", "100.002");

		await run("repay", "max", "USDC");

		expect(signed(1)?.[1]).toBe(100_002_000n);
		expect(aave.market("USDC").debt).toBe(0n);
	});

	it("max refuses before approving when the wallet cannot clear it", async () => {
		aave.owe("USDC", "100").hold("USDC", "60");

		await expect(run("repay", "max", "USDC")).rejects.toMatchObject({
			code: ErrorCode.INSUFFICIENT_FUNDS,
			message: "This takes 100 USDC, and the wallet has 60 USDC.",
		});
		expect(network.sent).toEqual([]);
	});

	it("max ETH wraps the shortfall and accounts for what is left of it", async () => {
		const market = aave.owe("WETH", "2").hold("WETH", "0.5").market("WETH");

		const outcome = await run("repay", "max", "ETH");

		const wrapped = parseEther("1.5002") + 1n;
		expect(network.sent[0]).toMatchObject({ to: WETH, value: wrapped });
		expect(market).toMatchObject({ debt: 0n, held: parseEther("0.0002") + 1n });
		expect(outcome).toMatchObject({
			amount: "2",
			note: expect.stringMatching(/^0\.000200000000000001 WETH was wrapped .* not needed/),
		});
	});

	it("keeps the ETH for gas out of the allowance for interest", async () => {
		aave.owe("WETH", "2").hold("WETH", "2.0000001").native = parseEther("0.0001");

		await run("repay", "max", "WETH");

		expect(aave.actions).toEqual(["approve", "repay"]);
		expect(aave.market("WETH").debt).toBe(0n);
	});

	it("takes no more than is owed when asked for more", async () => {
		aave.owe("USDC", "100").hold("USDC", "500");

		const outcome = await run("repay", "400", "USDC");

		expect(outcome).toMatchObject({ amount: "100" });
		expect(aave.market("USDC").held).toBe(parseUnits("400", 6));
	});

	it("pays a part to the unit", async () => {
		aave.supply("WETH", "1").owe("USDC", "100").hold("USDC", "60");

		const outcome = await run("repay", "40", "USDC");

		expect(aave.market("USDC").debt).toBe(parseUnits("60", 6));
		// 2000 × 0.83 / 100 before, and / 60 after.
		expect(outcome.healthFactorBefore).toBeCloseTo(16.6);
		expect(outcome.healthFactorAfter).toBeCloseTo(27.67, 2);
	});

	it("says so when there is nothing to repay", async () => {
		await expect(run("repay", "max", "USDC")).rejects.toMatchObject({
			message: "This wallet owes Aave no USDC, so there is nothing to repay.",
		});
	});

	// Fibrous lists neither GHO nor EURC, and both can be borrowed.
	it("works for a debt in a token Fibrous does not list", async () => {
		aave.owe("GHO", "25").hold("GHO", "30");

		await run("repay", "max", "gho");

		expect(aave.market("GHO").debt).toBe(0n);
	});
});

describe("the health factor", () => {
	// 1 WETH backs 1660 dollars of debt at a health factor of 1.
	beforeEach(() => aave.supply("WETH", "1"));

	it("refuses a borrow that ends under 1.1, and says how much would not", async () => {
		aave.owe("USDC", "1300");

		const error = await failureOf(run("borrow", "250", "USDC"));

		expect(error.code).toBe(ErrorCode.HEALTH_FACTOR);
		expect(error.message).toContain("would leave the health factor at 1.07, from 1.27");
		expect(error.message).toContain("Up to 209 USDC can be borrowed");
		expect(error.message).toContain("--accept-risk");
		expect(error.details).toMatchObject({ largestSafeAmount: "209" });
		expect(network.sent).toEqual([]);

		// The advice has to hold: the old one, followed, led to exactly 1.0.
		const outcome = await run("borrow", "209", "USDC");
		expect(outcome.healthFactorAfter).toBeGreaterThanOrEqual(1.1);
	});

	it("refuses a withdrawal that ends under 1.1, and says how much would not", async () => {
		aave.owe("USDC", "1000");

		const error = await failureOf(run("withdraw", "0.39", "ETH"));

		expect(error.code).toBe(ErrorCode.HEALTH_FACTOR);
		expect(error.details).toMatchObject({ largestSafeAmount: "0.3373" });
		expect(network.sent).toEqual([]);

		const outcome = await run("withdraw", "0.3373", "ETH");
		expect(outcome.healthFactorAfter).toBeGreaterThanOrEqual(1.1);
		expect(outcome.warning).toContain("ends at 1.10");
	});

	it("goes there all the same for a caller who accepts the risk", async () => {
		aave.owe("USDC", "1300");

		const outcome = await run("borrow", "250", "USDC", { acceptRisk: true });

		expect(aave.actions).toEqual(["borrow"]);
		expect(outcome.healthFactorBefore).toBeCloseTo(1.277, 3);
		expect(outcome.healthFactorAfter).toBeCloseTo(1.071, 3);
		expect(outcome.warning).toContain("ends at 1.07");
	});

	it("says how much can leave when Aave itself refuses", async () => {
		aave.owe("USDC", "1000");

		const error = await failureOf(run("withdraw", "max", "WETH"));

		expect(error).toMatchObject({
			code: ErrorCode.HEALTH_FACTOR,
			details: {
				revert: "HealthFactorLowerThanLiquidationThreshold",
				largestSafeAmount: "0.3373",
			},
		});
		expect(error.message).toContain("Up to 0.3373 WETH can be withdrawn");
	});

	// An eMode raises the threshold, so each token that leaves takes more with it.
	it("counts a withdrawal at the wallet's eMode threshold", async () => {
		aave.eMode = { id: 1, threshold: 9_300 };
		aave.owe("USDC", "1500");

		const error = await failureOf(run("withdraw", "0.15", "WETH"));

		const { largestSafeAmount } = error.details as { largestSafeAmount: string };
		expect(Number(largestSafeAmount)).toBeCloseTo(0.1129, 3);
		const outcome = await run("withdraw", largestSafeAmount, "WETH");
		expect(outcome.healthFactorAfter).toBeGreaterThanOrEqual(1.1);
	});

	it("does not hold back a supply that backs nothing", async () => {
		aave.supply("USDC", "500").owe("GHO", "1580");

		const outcome = await run("withdraw", "max", "USDC");

		expect(outcome.healthFactorAfter).toBeCloseTo(1.05, 2);
		expect(outcome.warning).toBeUndefined();
	});

	it("explains a borrow against a supply with no borrowing power", async () => {
		aave.supply("WETH", "0").supply("USDC", "50000");

		const error = await failureOf(run("borrow", "1", "GHO"));

		expect(error.message).toContain("Nothing this wallet has in Aave can be borrowed against");
	});

	/**
	 * Models call tools in parallel. Each of these is fine by itself and the two
	 * are not, and each read the position before the other had landed.
	 */
	it("is not talked past by two borrows at once", async () => {
		// Long enough for the second to have read and passed everything.
		aave.onBroadcast = () => sleep(300);

		const both = await Promise.allSettled([
			run("borrow", "800", "USDC"),
			run("borrow", "800", "GHO"),
		]);

		expect(both.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
		expect(network.sent).toHaveLength(1);
	});
});

describe("an endpoint that cannot run a bundle", () => {
	beforeEach(() => {
		aave.runsBundles = false;
	});

	it("still refuses an unhealthy borrow, by arithmetic", async () => {
		aave.supply("WETH", "1").owe("USDC", "1300");

		const error = await failureOf(run("borrow", "250", "USDC"));

		expect(error.code).toBe(ErrorCode.HEALTH_FACTOR);
		expect(error.details?.healthFactorAfter).toBeCloseTo(1.071, 3);
		expect(network.sent).toEqual([]);
	});

	it("still finds a full market before the approval for it", async () => {
		aave.hold("USDC", "100").market("USDC").supplyCap = 1;

		await expect(run("supply", "100", "USDC")).rejects.toMatchObject({
			details: { revert: "SupplyCapExceeded" },
		});
		expect(network.sent).toEqual([]);
	});

	it("does not take the missing approval for a refusal", async () => {
		aave.hold("USDC", "100");

		await run("supply", "100", "USDC");

		expect(aave.actions).toEqual(["approve", "supply"]);
	});
});

describe("the signing policy", () => {
	// The approval is within every rule here and the supply is not, so asking at
	// each signature would have left the approval behind.
	it("is asked about the last step before the first is signed", async () => {
		aave.hold("USDC", "100");
		const usdc = { symbol: "USDC", decimals: 6, amount: "50" };
		savePolicy({ dailyToken: { base: { [aave.market("USDC").address]: usdc } } });

		await expect(run("supply", "100", "USDC")).rejects.toMatchObject({
			code: ErrorCode.POLICY_BLOCKED,
			details: { rule: "dailyToken" },
		});
		expect(network.sent).toEqual([]);
	});
});

describe("simulate", () => {
	it("runs the whole request on the chain and sends none of it", async () => {
		aave.supply("cbBTC", "0.1").owe("USDC", "2000");

		const outcome = await run("supply", "1", "ETH", { simulate: true });

		expect(outcome).toMatchObject({
			simulated: true,
			amount: "1",
			wrapped: "1",
			steps: [{ step: "wrap" }, { step: "approve" }, { step: "supply" }],
			gas: 600_000n,
			feeWei: 600_000n * network.gasPrice,
		});
		expect(outcome.healthFactorBefore).toBeCloseTo(1.95);
		expect(outcome.healthFactorAfter).toBeCloseTo(2.78);
		expect(network.sent).toEqual([]);
	});

	// It used to answer success for a billion cbETH against no collateral.
	it("fails where the real thing would", async () => {
		aave.supply("WETH", "1");

		await expect(run("borrow", "1", "cbETH", { simulate: true })).rejects.toMatchObject({
			message: "This asset cannot be borrowed.",
		});
	});
});

describe("a request that makes no sense", () => {
	it.each(["supply", "borrow"] as const)("does not take max for %s", async (action) => {
		await expect(run(action, "max", "USDC")).rejects.toMatchObject({
			code: ErrorCode.INVALID_AMOUNT,
		});
		expect(network.requests).toEqual([]);
	});

	it("needs a session", async () => {
		resetMachine();

		await expect(run("supply", "1", "USDC")).rejects.toMatchObject({
			code: ErrorCode.NOT_AUTHENTICATED,
		});
	});
});

describe("a transaction nobody knows the outcome of", () => {
	it("is not offered as something to run again", async () => {
		aave.hold("USDC", "100").onBroadcast = () => {
			if (network.sent.length === 1) throw new RpcFailure(-32603, "internal error");
		};

		const error = await failureOf(run("supply", "100", "USDC"));

		expect(error.code).toBe(ErrorCode.TX_UNCONFIRMED);
		expect(error.details).toEqual({
			txHash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
			chain: "base",
			completed: [{ step: "approve", hash: network.sent[0]!.hash }],
		});
		expect(error.message).toContain("It may still go through");
		expect(error.message).not.toContain("Running this again");
	}, 15_000);
});
