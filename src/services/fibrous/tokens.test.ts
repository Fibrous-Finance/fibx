import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import { FakeNetwork, RpcFailure } from "../../testing/network.js";
import { resetMachine } from "../../testing/wallet.js";
import { SUPPORTED_CHAINS } from "../chain/constants.js";
import type * as Tokens from "./tokens.js";
import { findToken, getTokens, PRICE_MAX_AGE_MS, resolveToken } from "./tokens.js";

const BASE = SUPPORTED_CHAINS.base;
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const row = { symbol: "USDC", name: "USD Coin", address: USDC, decimals: 6, price: "1" };

let network: FakeNetwork;

beforeEach(() => {
	resetMachine();
	network = new FakeNetwork().install();
});

const offline = () => vi.stubGlobal("fetch", () => Promise.reject(new TypeError("fetch failed")));

describe("the token list", () => {
	it("is asked for once when several calls want it at once", async () => {
		await Promise.all([getTokens(BASE), getTokens(BASE), getTokens(BASE)]);

		expect(network.requests).toEqual(["GET /base/tokens"]);
	});

	it("is kept for a day, but its prices for minutes", async () => {
		await getTokens(BASE);
		vi.useFakeTimers({ now: Date.now() + PRICE_MAX_AGE_MS + 1_000, toFake: ["Date"] });
		try {
			await getTokens(BASE);
			expect(network.requests).toHaveLength(1);

			await getTokens(BASE, PRICE_MAX_AGE_MS);
			expect(network.requests).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});

	// A price from yesterday next to a real balance is a wrong number, and it
	// would also judge a swap. The names are still right.
	it("outlives an outage without its prices", async () => {
		await getTokens(BASE);
		offline();
		vi.useFakeTimers({ now: Date.now() + 2 * 24 * 60 * 60 * 1000, toFake: ["Date"] });
		try {
			const usdc = findToken(await getTokens(BASE), "USDC");

			expect(usdc).toMatchObject({ address: USDC, decimals: 6 });
			expect(usdc).not.toHaveProperty("price");
		} finally {
			vi.useRealTimers();
		}
	});

	/**
	 * A send reads the list up to four times. Each of them waited out three
	 * timeouts of 15 seconds, and no client waits that long.
	 */
	it("costs one short wait when its host hangs, and none for a while after", async () => {
		await getTokens(BASE);
		const waits: number[] = [];
		vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
			waits.push(ms);
			return AbortSignal.abort(new DOMException("timed out", "TimeoutError"));
		});
		vi.stubGlobal("fetch", (_url: string, { signal }: RequestInit) =>
			Promise.reject(signal!.reason as Error)
		);
		vi.useFakeTimers({ now: Date.now() + 2 * 24 * 60 * 60 * 1000, toFake: ["Date"] });
		try {
			for (let i = 0; i < 4; i++) await getTokens(BASE);
			expect(waits).toEqual([5_000, 5_000]);

			vi.setSystemTime(Date.now() + 60_000);
			await getTokens(BASE);
			expect(waits).toHaveLength(4);
		} finally {
			vi.useRealTimers();
			vi.restoreAllMocks();
		}
	});

	it("is an error when there was never one", async () => {
		offline();

		await expect(getTokens(BASE)).rejects.toMatchObject({ code: ErrorCode.FIBROUS_ERROR });
	});

	it("drops a row that is not a token, and keeps the rest", async () => {
		vi.stubGlobal("fetch", async () =>
			Response.json([row, { ...row, address: "0x1" }, { ...row, decimals: -1 }, null])
		);

		await expect(getTokens(BASE)).resolves.toHaveLength(1);
	});

	/**
	 * FibX knows two tokens of every chain by itself. "send 2 USDC" sent 2 ETH
	 * once the list had USDC at the zero address, and 2 WETH from WETH's.
	 */
	it.each([
		["another token at the native coin's address", { address: BASE.nativeTokenAddress }],
		["another token at the wrapped coin's address", { address: BASE.wrappedNativeAddress }],
		[
			"the native coin with other decimals",
			{ address: BASE.nativeTokenAddress, symbol: "ETH", decimals: 20 },
		],
		["the native coin at another address", { symbol: "ETH", decimals: 18 }],
		["the wrapped coin at another address", { symbol: "weth", decimals: 18 }],
	])("drops %s", async (_what, wrong) => {
		const others = network.tokens.base.filter(({ symbol }) => symbol !== "USDC");
		vi.stubGlobal("fetch", async () => Response.json([{ ...row, ...wrong }, ...others]));

		await expect(getTokens(BASE)).resolves.toMatchObject([
			{ symbol: "ETH", address: BASE.nativeTokenAddress },
			{ symbol: "WETH", address: BASE.wrappedNativeAddress },
			{ symbol: "DAI" },
		]);
	});

	it.each(["hyperevm", "monad"] as const)("keeps the two of %s where they are", async (name) => {
		const symbols = (await getTokens(SUPPORTED_CHAINS[name])).map(({ symbol }) => symbol);

		expect(symbols).toEqual(network.tokens[name].map(({ symbol }) => symbol));
	});

	// Names end up in a terminal and in a model's context.
	it("strips what could drive a terminal from a name", async () => {
		vi.stubGlobal("fetch", async () =>
			Response.json([{ ...row, name: "USD\u001b[2J Coin\u202e" }])
		);

		await expect(getTokens(BASE)).resolves.toMatchObject([{ name: "USD[2J Coin" }]);
	});
});

describe("finding a token", () => {
	const usdt = {
		symbol: "USD₮0",
		address: "0x1111111111111111111111111111111111111111",
	} as const;
	const list = [{ symbol: "USDC", address: USDC } as const, usdt];

	it.each(["usdc", " USDC ", USDC, USDC.toUpperCase()])("reads %s", (wanted) => {
		expect(findToken(list, wanted)?.symbol).toBe("USDC");
	});

	// No keyboard has ₮.
	it("finds USD₮0 as people type it", () => {
		expect(findToken(list, "usdt0")).toBe(usdt);
	});

	// Either contract could be the counterfeit, and the list would have chosen.
	it("refuses to pick between two tokens of one name", () => {
		expect(() => findToken([...list, { ...usdt, symbol: "USDC" }], "USDC")).toThrow(
			expect.objectContaining({ code: ErrorCode.TOKEN_AMBIGUOUS })
		);
	});

	it("names the token and the chain when there is none", async () => {
		await expect(resolveToken("PEPE", BASE)).rejects.toMatchObject({
			code: ErrorCode.TOKEN_NOT_SUPPORTED,
			message: expect.stringMatching(/PEPE.*base/),
		});
	});
});

describe("a token that is signed for", () => {
	// What was confirmed is remembered for as long as the process runs.
	let resolveVerifiedToken: typeof Tokens.resolveVerifiedToken;

	beforeEach(async () => {
		vi.resetModules();
		({ resolveVerifiedToken } = await import("./tokens.js"));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	const reads = () => network.requests.filter((request) => request === "rpc eth_call").length;

	it("is checked against its contract in one request, once", async () => {
		await expect(resolveVerifiedToken("usdc", BASE)).resolves.toMatchObject(row);
		expect(reads()).toBe(1);

		await resolveVerifiedToken(USDC, BASE);
		expect(reads()).toBe(1);
	});

	// "send 1 USDC" signed 100 USDC and reported 1.
	it("is refused when the list has other decimals", async () => {
		network.token("base", "USDC").decimals = 8;

		await expect(resolveVerifiedToken("USDC", BASE)).rejects.toMatchObject({
			code: ErrorCode.FIBROUS_ERROR,
			message:
				`Fibrous's token list has USDC with 8 decimals at ${USDC}, and the contract there says ` +
				"USDC with 6. One of them is wrong, so nothing was signed.",
			details: {
				address: USDC,
				listed: { symbol: "USDC", decimals: 8 },
				contract: { symbol: "USDC", decimals: 6 },
			},
		});
	});

	it("is refused when the list has it at another token's address", async () => {
		const address = "0x1111111111111111111111111111111111111111";
		network.contracts.base.push({ symbol: "PEPE", name: "", decimals: 18, address });
		network.token("base", "DAI").address = address;

		await expect(resolveVerifiedToken("DAI", BASE)).rejects.toMatchObject({
			code: ErrorCode.FIBROUS_ERROR,
			message: expect.stringContaining("the contract there says PEPE with 18"),
		});
	});

	// A contract at any address can say that it is USDC with 6 decimals, and then
	// the list and the contract agree. These two are not theirs to say.
	it.each([
		["USDC", 6],
		["WETH", 18],
	])("is not a counterfeit of %s, whatever its contract says", async (symbol, decimals) => {
		const address = "0x1111111111111111111111111111111111111111";
		network.contracts.base.push({ symbol, name: "", decimals, address });
		network.token("base", symbol).address = address;

		await expect(resolveVerifiedToken(symbol, BASE)).rejects.toMatchObject({
			code: ErrorCode.TOKEN_NOT_SUPPORTED,
		});
		await expect(resolveVerifiedToken(address, BASE)).rejects.toMatchObject({
			code: ErrorCode.TOKEN_NOT_SUPPORTED,
		});
	});

	it("is refused when there is no contract", async () => {
		network.on("eth_call", (_params, _chain, next) => {
			network.contracts.base = [];
			network.tokens.base = [];
			return next();
		});

		await expect(resolveVerifiedToken("USDC", BASE)).rejects.toMatchObject({
			code: ErrorCode.FIBROUS_ERROR,
			message: expect.stringContaining("no token answers there"),
		});
	});

	// The list has XAUT0 on Monad, and the contract says XAUt0.
	it("may be spelled in another case", async () => {
		network.token("monad", "BTC.b").symbol = "BTC.B";

		await expect(resolveVerifiedToken("btc.b", SUPPORTED_CHAINS.monad)).resolves.toMatchObject({
			symbol: "BTC.B",
		});
	});

	// The contract is whoever's the list points at, and its answer is printed.
	it("does not let a contract write to the terminal", async () => {
		const address = "0x1111111111111111111111111111111111111111";
		const token = { symbol: "\u001b[2JFREE\u202e", name: "", decimals: 6, address } as const;
		network.contracts.base.push(token);
		network.token("base", "DAI").address = address;

		await expect(resolveVerifiedToken("DAI", BASE)).rejects.toMatchObject({
			message: expect.stringContaining("the contract there says [2JFREE with 6"),
		});
	});

	it("is not asked for when it is the chain's own coin, which has no contract", async () => {
		await expect(resolveVerifiedToken("ETH", BASE)).resolves.toMatchObject({
			address: BASE.nativeTokenAddress,
			decimals: 18,
		});
		expect(network.requests).toEqual(["GET /base/tokens"]);
	});

	// The list is kept for a day: a bad minute at Fibrous is no bad day here.
	it("is good again as soon as the list is", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		network.token("base", "USDC").decimals = 8;
		await expect(resolveVerifiedToken("USDC", BASE)).rejects.toThrow();

		vi.setSystemTime(Date.now() + 60_000);
		network.token("base", "USDC").decimals = 6;

		await expect(resolveVerifiedToken("USDC", BASE)).resolves.toMatchObject({ decimals: 6 });
	});

	it.each([
		["is down", () => BASE.rpcUrls.forEach((url) => network.down.add(new URL(url).host))],
		[
			"has an internal error",
			() =>
				network.on("eth_call", () => {
					throw new RpcFailure(-32603, "internal error");
				}),
		],
	])("is not called wrong because the RPC %s", async (_what, fail) => {
		fail();

		const error = await resolveVerifiedToken("USDC", BASE).catch((reason: unknown) => reason);

		expect(explainError(error).code).toBe(ErrorCode.RPC_ERROR);
	});
});
