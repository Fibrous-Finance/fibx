import { beforeEach, describe, expect, it } from "vitest";
import { ErrorCode } from "../../lib/errors.js";
import { FakeNetwork } from "../../testing/network.js";
import { importTestKey, resetMachine, WALLET } from "../../testing/wallet.js";
import { FakeAave } from "../../testing/aave.js";
import { getAavePosition, getOwnAavePosition } from "./position.js";

let network: FakeNetwork;
let aave: FakeAave;

beforeEach(() => {
	resetMachine();
	network = new FakeNetwork().install();
	aave = new FakeAave(network, WALLET);
});

describe("getAavePosition", () => {
	/**
	 * Aave's totals count collateral only, and USDC on Base is none since its LTV
	 * went to 0. `aave status` showed zeros for a wallet with 50,152 USDC in it.
	 */
	it("shows a supply that backs nothing", async () => {
		aave.supply("USDC", "50152.12");

		expect(await getAavePosition(WALLET)).toMatchObject({
			supplies: [
				{ symbol: "USDC", amount: "50152.12", usd: 50152.12, usedAsCollateral: false },
			],
			borrows: [],
			suppliedUsd: 50152.12,
			collateralUsd: 0,
			netUsd: 50152.12,
			healthFactor: null,
		});
	});

	it("lists each asset with its value, largest first, and nets them", async () => {
		aave.supply("USDC", "100").supply("WETH", "2").owe("GHO", "300").owe("cbBTC", "0.01");

		const position = await getAavePosition(WALLET);

		expect(position.supplies).toEqual([
			{ symbol: "WETH", amount: "2", usd: 4_000, usedAsCollateral: true },
			{ symbol: "USDC", amount: "100", usd: 100, usedAsCollateral: false },
		]);
		expect(position.borrows).toEqual([
			{ symbol: "cbBTC", amount: "0.01", usd: 500 },
			{ symbol: "GHO", amount: "300", usd: 300 },
		]);
		expect(position).toMatchObject({
			suppliedUsd: 4_100,
			collateralUsd: 4_000,
			borrowedUsd: 800,
			netUsd: 3_300,
			availableBorrowsUsd: 2_400,
			ltv: 0.8,
			liquidationThreshold: 0.83,
		});
		expect(position.healthFactor).toBeCloseTo(4.15);
	});

	it("asks for all of it at once, whatever the number of markets", async () => {
		await getAavePosition(WALLET);

		expect(network.requests).toEqual(["rpc eth_call", "rpc eth_call", "rpc eth_call"]);
	});

	it("throws rather than reading a silent RPC as an empty account", async () => {
		network.down.add("mainnet.base.org").add("base.drpc.org").add("base-rpc.publicnode.com");

		await expect(getAavePosition(WALLET)).rejects.toThrow();
	});
});

describe("getOwnAavePosition", () => {
	it("needs a session, and only its address", async () => {
		await expect(getOwnAavePosition()).rejects.toMatchObject({
			code: ErrorCode.NOT_AUTHENTICATED,
		});

		// Expired long ago: no use for signing, and nothing here signs.
		const lapsed = Buffer.from(JSON.stringify({ exp: 1 })).toString("base64url");
		importTestKey({ type: "privy", privateKey: undefined, userJwt: `x.${lapsed}.x` });
		aave.supply("WETH", "1");

		await expect(getOwnAavePosition()).resolves.toMatchObject({
			wallet: WALLET,
			position: { suppliedUsd: 2_000 },
		});
	});
});
