import { beforeEach, describe, expect, it } from "vitest";
import { explainError } from "../../lib/explain-error.js";
import { ErrorCode } from "../../lib/errors.js";
import { FakeNetwork } from "../../testing/network.js";
import { WALLET } from "../../testing/wallet.js";
import { FakeAave } from "../../testing/aave.js";
import { getAaveMarkets } from "./markets.js";

let network: FakeNetwork;
let aave: FakeAave;

beforeEach(() => {
	network = new FakeNetwork().install();
	aave = new FakeAave(network, WALLET);
});

const read = async (symbol: string) =>
	(await getAaveMarkets()).find((market) => market.symbol === symbol)!;

describe("getAaveMarkets", () => {
	// The yearly rate was shown as the APY: 4.59% for what costs 4.70%.
	it.each([
		[0.0459, 4.697],
		[0.6, 82.212],
		[0, 0],
	])("compounds a rate of %s to %s%% a year", async (rate, apy) => {
		aave.market("USDC").borrowRate = rate;
		aave.market("USDC").supplyRate = rate;

		const usdc = await read("USDC");

		expect(usdc.borrowApy).toBeCloseTo(apy, 3);
		expect(usdc.supplyApy).toBeCloseTo(apy, 3);
	});

	it("says what cannot be done with a market, and what limits it", async () => {
		Object.assign(aave.market("USDC"), { supplyCap: 230_000_000, paused: true });
		Object.assign(aave.market("GHO"), { borrowCap: 5_000, frozen: true });

		expect(await getAaveMarkets()).toMatchObject([
			{ symbol: "WETH", borrowingEnabled: true, supplyCap: null, borrowCap: null },
			{ symbol: "USDC", paused: true, frozen: false, supplyCap: 230_000_000 },
			{ symbol: "cbBTC", ltv: 0.73, liquidationThreshold: 0.78 },
			{ symbol: "cbETH", borrowingEnabled: false },
			{ symbol: "GHO", paused: false, frozen: true, borrowCap: 5_000 },
		]);
	});

	it("gives amounts in tokens, with what is still there to borrow", async () => {
		expect(await read("USDC")).toMatchObject({
			totalSupply: "1000000",
			totalBorrow: "400000",
			availableLiquidity: "600000",
		});
	});

	// A rate-limited read came back as [], which says that Aave has no markets.
	it("throws when the markets cannot be read", async () => {
		let calls = 0;
		const usual = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const { method } = JSON.parse(String(init?.body)) as { method: string };
			// The first two find the reserves; the third asks about them.
			if (method === "eth_call" && ++calls > 2) {
				return new Response("rate limited", { status: 429 });
			}
			return usual(input, init);
		};

		const error = await getAaveMarkets().catch((reason: unknown) => reason);

		expect(explainError(error)).toMatchObject({ code: ErrorCode.RPC_ERROR });
	});
});
