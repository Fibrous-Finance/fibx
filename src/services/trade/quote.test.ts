import { beforeEach, describe, expect, it } from "vitest";
import { ErrorCode } from "../../lib/errors.js";
import { FakeNetwork } from "../../testing/network.js";
import { resetMachine } from "../../testing/wallet.js";
import { getQuote, type QuoteRequest } from "./quote.js";

let network: FakeNetwork;

beforeEach(() => {
	resetMachine();
	network = new FakeNetwork().install();
});

const quote = (request: Partial<QuoteRequest> = {}) =>
	getQuote({ amount: "1", from: "ETH", to: "USDC", chain: "base", ...request });

describe("getQuote", () => {
	it("prices a swap without a wallet", async () => {
		network.impact = 1;

		await expect(quote()).resolves.toMatchObject({
			amountOut: "1980",
			minReceived: "1970.1",
			rate: "1980",
			usdIn: 2_000,
			usdOut: 1_980,
			priceImpact: expect.closeTo(1, 6),
			route: [{ protocol: 5, displayName: "Uniswap V3", pool: expect.any(String) }],
		});
	});

	// toFixed(4) printed the price of one USDC in BTC as 0.0000.
	it("keeps the digits of a small rate", async () => {
		await expect(
			quote({ amount: "100", from: "MON", to: "BTC.b", chain: "monad" })
		).resolves.toMatchObject({ rate: "0.000000125" });
	});

	// A zero here once drew a green "0.00%" under a swap nothing was known about.
	it.each(["ETH", "USDC"])("says unknown when %s has no price", async (symbol) => {
		network.token("base", symbol).price = undefined;

		await expect(quote()).resolves.toMatchObject({ priceImpact: null });
	});

	it("still quotes when the names of the pools cannot be had", async () => {
		const { fetch } = globalThis;
		globalThis.fetch = (input, init) =>
			String(input instanceof Request ? input.url : input).endsWith("/protocols")
				? Promise.reject(new TypeError("fetch failed"))
				: fetch(input, init);

		await expect(quote()).resolves.toMatchObject({ route: [{ protocol: 5 }] });
	});

	it("is one to one for a wrap", async () => {
		await expect(quote({ to: "WETH" })).resolves.toMatchObject({
			operation: "wrap",
			amountOut: "1",
			rate: "1",
			priceImpact: 0,
		});
	});

	it.each([0, 90])("refuses a slippage of %s", async (slippage) => {
		await expect(quote({ slippage })).rejects.toMatchObject({
			code: ErrorCode.VALIDATION_ERROR,
		});
	});

	it("names a token the chain does not have", async () => {
		await expect(quote({ to: "DOGE" })).rejects.toMatchObject({
			code: ErrorCode.TOKEN_NOT_SUPPORTED,
			message: expect.stringContaining("DOGE"),
		});
	});
});
