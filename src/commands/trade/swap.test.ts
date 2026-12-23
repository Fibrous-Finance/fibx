import { beforeEach, describe, expect, it } from "vitest";
import {
	decodeFunctionData,
	encodeAbiParameters,
	erc20Abi,
	maxUint256,
	pad,
	parseUnits,
	toEventSelector,
	type Address,
} from "viem";
import { ErrorCode } from "../../lib/errors.js";
import { SUPPORTED_CHAINS } from "../../services/chain/constants.js";
import { fibx, fibxJson } from "../../testing/cli.js";
import { FakeNetwork, type SentTransaction } from "../../testing/network.js";
import { FRIEND, importFreshKey, resetMachine } from "../../testing/wallet.js";

const { routerAddress, routerAbi } = SUPPORTED_CHAINS.base;

let network: FakeNetwork;
let wallet: Address;

beforeEach(() => {
	resetMachine();
	wallet = importFreshKey();
	network = new FakeNetwork().install().hold("base", "USDC", wallet, 1_000_000_000n);
});

const trade = (...options: string[]) => fibxJson("trade", "100", "USDC", "DAI", ...options);

function floorOf(tx: SentTransaction | undefined): bigint {
	const { functionName, args } = decodeFunctionData({ abi: routerAbi, data: tx!.data });
	if (functionName !== "swap") throw new Error(`the router was asked for ${functionName}`);
	return args[0].min_received;
}

const allowanceIn = (tx: SentTransaction | undefined) =>
	decodeFunctionData({ abi: erc20Abi, data: tx!.data }).args![1];

describe("fibx trade", () => {
	it("says what it will do before it does it, and what came of it after", async () => {
		const { stdout, stderr, exitCode } = await fibx("trade", "100", "USDC", "DAI");

		const [approval, swap] = network.sent;
		expect(stdout).toContain("100 USDC → ~100 DAI\n  At least 99.5 DAI, or it reverts");
		expect(stdout).toMatch(new RegExp(`txHash +${swap!.hash}`));
		expect(stderr.split("\n").map((line) => line.slice(2))).toEqual([
			`Approval sent: ${approval!.hash}`,
			"Token approved",
			`Swap sent: ${swap!.hash}`,
			"Swap confirmed",
			"",
		]);
		expect(exitCode).toBe(0);
	});

	// `output` is what the route promised. This is what the wallet got.
	it("reads the amount received from the receipt", async () => {
		const transfer = (token: Address, to: Address, amount: string) => ({
			address: token,
			topics: [
				toEventSelector("Transfer(address,address,uint256)"),
				pad(routerAddress),
				pad(to),
			],
			data: encodeAbiParameters([{ type: "uint256" }], [parseUnits(amount, 18)]),
			blockNumber: "0x1",
			blockHash: pad("0x1"),
			transactionHash: pad("0x1"),
			transactionIndex: "0x0",
			logIndex: "0x0",
			removed: false,
		});
		const [dai, weth] = ["DAI", "WETH"].map((symbol) => network.token("base", symbol).address);
		network.on("eth_getTransactionReceipt", (_params, _chain, next) => ({
			...(next() as object),
			logs: [
				transfer(dai!, FRIEND, "7"), // a pool's fee, on its way to someone else
				transfer(weth!, wallet, "5"),
				transfer(dai!, wallet, "99.25"),
				transfer(dai!, wallet, "0.5"),
			],
		}));

		await expect(trade()).resolves.toMatchObject({
			data: { output: "~100 DAI", received: "99.75 DAI" },
		});
	});

	it("approves everything only with --approve-max", async () => {
		await trade();
		await trade("--approve-max");

		const [exact, , unlimited] = network.sent;
		expect(allowanceIn(exact)).toBe(parseUnits("100", 6));
		expect(allowanceIn(unlimited)).toBe(maxUint256);
	});

	it("does not call the swap confirmed when only the approval was", async () => {
		network.outcome = ({ to }) => (to === routerAddress ? "reverted" : "success");

		const { stdout, stderr, exitCode } = await fibx("trade", "100", "USDC", "DAI");

		expect(stderr).toContain("Token approved");
		expect(stderr).toContain("TX_REVERTED");
		expect(stdout + stderr).not.toContain("confirmed");
		expect(exitCode).toBe(1);
	});
});

describe("fibx trade --simulate", () => {
	it("sends nothing, and says what it would take", async () => {
		network.allow("base", "USDC", wallet, "router", parseUnits("100", 6));

		const { data, stderr, exitCode } = await trade("--simulate");

		expect(data).toEqual({
			mode: "SIMULATION (no TX sent)",
			input: "100 USDC",
			output: "~100 DAI",
			minReceived: "99.5 DAI",
			priceImpact: "0.00%",
			requiresApproval: false,
			estimatedGas: "100000",
			estimatedFee: "0.0000001 ETH",
			router: routerAddress,
			chain: "base",
		});
		expect(stderr).not.toContain("sent");
		expect(exitCode).toBe(0);
		expect(network.sent).toEqual([]);
	});

	// 0.10 approved the token for a simulation, and unlimited at that.
	it("sends no approval either, and leaves out a fee nobody can know", async () => {
		const { data } = await trade("--simulate", "--approve-max");

		expect(data).toMatchObject({ requiresApproval: true });
		expect(data).not.toHaveProperty("estimatedGas");
		expect(data).not.toHaveProperty("estimatedFee");
		expect(network.sent).toEqual([]);
	});
});

describe("the terms of a trade", () => {
	it("are the floor of --min-received where the price would allow less", async () => {
		await trade("--min-received", "99.9");

		expect(floorOf(network.sent[1])).toBe(parseUnits("99.9", 18));
	});

	it("stop it when the price is below --min-received already", async () => {
		const { data, exitCode } = await trade("--min-received", "100.5");

		expect(data).toMatchObject({
			code: ErrorCode.PRICE_MOVED,
			details: { amountOut: "100", minReceived: "100.5" },
		});
		expect(exitCode).toBe(1);
		expect(network.sent).toEqual([]);
	});

	// `--min-received "$MIN"` with MIN unset is somebody who wants a floor. Taken
	// for none, the swap goes out at whatever the price is.
	it.each(["", "0", "abc"])("have no swap without a floor for %j", async (floor) => {
		const { data, exitCode } = await trade("--min-received", floor);

		expect(data).toMatchObject({ error: true, code: ErrorCode.INVALID_AMOUNT });
		expect(exitCode).toBe(2);
		expect(network.sent).toEqual([]);
	});

	it("are the slippage of --slippage", async () => {
		await trade("--slippage", "2");

		expect(floorOf(network.sent[1])).toBe(parseUnits("98", 18));
	});

	// parseFloat read this as 1, and a comma dropped from it as 15.
	it.each(["1,5", "abc", "-1", "1e1", ""])("are not guessed from --slippage %j", async (slip) => {
		const { data, exitCode } = await trade(`--slippage=${slip}`);

		expect(data).toMatchObject({ error: true, code: ErrorCode.VALIDATION_ERROR });
		expect(exitCode).toBe(2);
		expect(network.requests).toEqual([]);
	});

	it("do not give away a fifth of the value unless told that it may", async () => {
		network.impact = 20;

		const refused = await trade();
		expect(refused.data).toMatchObject({
			code: ErrorCode.PRICE_IMPACT,
			details: { priceImpact: expect.closeTo(20, 6) },
		});
		expect(refused.exitCode).toBe(1);
		expect(network.sent).toEqual([]);

		const accepted = await trade("--max-price-impact", "20.5");
		expect(accepted.data).toMatchObject({ priceImpact: "20.00%", received: "80 DAI" });
	});

	it("say so when the price is bad and still within the limit", async () => {
		network.impact = 5;

		const { stdout } = await fibx("trade", "100", "USDC", "DAI");

		expect(stdout).toContain("Price impact 5.00%");
	});
});
