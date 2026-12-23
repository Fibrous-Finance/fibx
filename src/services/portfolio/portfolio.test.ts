import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseEther } from "viem";
import { ErrorCode } from "../../lib/errors.js";
import { FakeNetwork } from "../../testing/network.js";
import { importTestKey, resetMachine, WALLET } from "../../testing/wallet.js";
import { SUPPORTED_CHAINS, type ChainName } from "../chain/constants.js";
import { FakeAave } from "../../testing/aave.js";
import { getPortfolio } from "./portfolio.js";

let network: FakeNetwork;
let aave: FakeAave;

beforeEach(() => {
	resetMachine();
	importTestKey();
	network = new FakeNetwork().install();
	network.native = 0n;
	aave = new FakeAave(network, WALLET);
	aave.native = 0n;
});

afterEach(() => {
	vi.useRealTimers();
});

const cutOff = (...chains: ChainName[]) => {
	for (const chain of chains) {
		for (const url of SUPPORTED_CHAINS[chain].rpcUrls) network.down.add(new URL(url).host);
	}
};

describe("getPortfolio", () => {
	it("adds up every chain and what Aave holds, less what is owed there", async () => {
		aave.native = parseEther("1");
		network.hold("base", "USDC", WALLET, 250_000_000n);
		network.hold("hyperevm", "WHYPE", WALLET, parseEther("2"));
		// The dollars of a supply with no borrowing power count like any other.
		aave.supply("USDC", "1000").supply("WETH", "1").owe("GHO", "400");

		const portfolio = await getPortfolio();

		expect(portfolio).not.toHaveProperty("incomplete");
		expect(portfolio).toMatchObject({
			wallet: WALLET,
			chains: [
				{ chain: "base", totalUsd: 2_250 },
				{ chain: "hyperevm", totalUsd: 50 },
			],
			defi: [
				{
					protocol: "Aave V3",
					suppliedUsd: 3_000,
					collateralUsd: 2_000,
					debtUsd: 400,
					netUsd: 2_600,
					healthFactor: 4.15,
					supplies: [{ symbol: "WETH" }, { symbol: "USDC" }],
					borrows: [{ symbol: "GHO", amount: "400" }],
				},
			],
			totalUsd: 4_900,
		});
	});

	// With Base down it printed "Portfolio loaded" and $45.88, for a wallet worth
	// $19,709.
	it("names a chain it could not read, and Aave with it", async () => {
		network.hold("hyperevm", "WHYPE", WALLET, parseEther("2"));
		cutOff("base");

		const portfolio = await getPortfolio();

		expect(portfolio.totalUsd).toBe(50);
		expect(portfolio.chains.map(({ chain }) => chain)).toEqual(["hyperevm"]);
		expect(portfolio.incomplete?.sort((a, b) => a.source.localeCompare(b.source))).toEqual([
			{ source: "Aave V3 on base", reason: expect.stringContaining("did not answer") },
			{ source: "base", reason: expect.stringContaining("did not answer") },
		]);
	}, 15_000);

	it("counts a holding without a price as unknown, and says so", async () => {
		delete network.token("base", "DAI").price;
		network.hold("base", "DAI", WALLET, parseEther("70"));

		const { chains, totalUsd, incomplete } = await getPortfolio();

		expect(chains[0]!.assets).toEqual([
			{ symbol: "DAI", balance: "70", price: null, usdValue: null },
		]);
		expect(totalUsd).toBe(0);
		expect(incomplete).toEqual([{ source: "base", reason: "No current price for DAI." }]);
	});

	// The token list is cached for a day, and so were the prices in it.
	it("does not value anything at a price from an hour ago", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		aave.native = parseEther("1");
		await getPortfolio();
		for (const symbol of ["ETH", "WETH"]) network.token("base", symbol).price = 1_500;
		vi.setSystemTime(Date.now() + 60 * 60 * 1000);

		expect((await getPortfolio()).totalUsd).toBe(1_500);
	});

	it("fails when nothing at all could be read", async () => {
		cutOff("base", "hyperevm", "monad");

		await expect(getPortfolio()).rejects.toMatchObject({
			code: ErrorCode.RPC_ERROR,
			message: expect.stringContaining("Nothing could be read"),
		});
	}, 15_000);

	it("needs a session", async () => {
		resetMachine();

		await expect(getPortfolio()).rejects.toMatchObject({ code: ErrorCode.NOT_AUTHENTICATED });
	});
});
