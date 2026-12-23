import { beforeEach, describe, expect, it } from "vitest";
import { decodeFunctionData, erc20Abi, parseEther } from "viem";
import { ErrorCode } from "../../lib/errors.js";
import { fibx, fibxJson } from "../../testing/cli.js";
import { FakeNetwork, RpcFailure } from "../../testing/network.js";
import { FRIEND, importFreshKey, resetMachine } from "../../testing/wallet.js";

let network: FakeNetwork;

beforeEach(() => {
	resetMachine();
	importFreshKey();
	network = new FakeNetwork().install();
});

describe("fibx send", () => {
	it("sends the native coin and says who got it", async () => {
		const { data, stderr, exitCode } = await fibxJson("send", "0.5", FRIEND);

		const [transfer] = network.sent;
		expect(transfer).toMatchObject({ to: FRIEND.toLowerCase(), value: parseEther("0.5") });
		expect(data).toEqual({
			amount: "0.5",
			token: "ETH",
			recipient: FRIEND,
			txHash: transfer!.hash,
			explorer: `https://basescan.org/tx/${transfer!.hash}`,
			chain: "base",
		});
		expect(stderr).toContain("Transfer confirmed");
		expect(exitCode).toBe(0);
	});

	it("sends a token on the chain it is told", async () => {
		await fibx("send", "2.5", FRIEND, "btc.b", "--chain", "monad");

		const [transfer] = network.sent;
		expect(transfer!.chain).toBe("monad");
		expect(decodeFunctionData({ abi: erc20Abi, data: transfer!.data }).args).toEqual([
			FRIEND,
			250_000_000n,
		]);
	});

	// `fibx send 100 0x… "$TOKEN"` with TOKEN unset. Without a token this sends
	// the native coin, so it sent 100 ETH.
	it.each(["", " "])("sends nothing at all for the token %j", async (token) => {
		const { data, exitCode } = await fibxJson("send", "1", FRIEND, token);

		expect(data).toMatchObject({ error: true, code: ErrorCode.VALIDATION_ERROR });
		expect(exitCode).toBe(2);
		expect(network.sent).toEqual([]);
	});

	it("sends nothing with --simulate, and says what it would cost", async () => {
		const { data, exitCode } = await fibxJson("send", "0.5", FRIEND, "--simulate");

		expect(data).toEqual({
			mode: "SIMULATION (no TX sent)",
			amount: "0.5 ETH",
			recipient: FRIEND,
			estimatedGas: "100000",
			estimatedFee: "0.0000001 ETH",
			chain: "base",
		});
		expect(exitCode).toBe(0);
		expect(network.sent).toEqual([]);
	});

	it("says what is missing when the wallet cannot pay for it", async () => {
		network.on("eth_estimateGas", () => {
			throw new RpcFailure(3, "execution reverted: ERC20: transfer amount exceeds balance");
		});

		const { stdout, stderr, exitCode } = await fibx("send", "5", FRIEND, "USDC");

		expect(stderr).toContain("[INSUFFICIENT_FUNDS] The token balance does not cover it.");
		expect(stdout).toBe("");
		expect(exitCode).toBe(1);
	});
});
