import { beforeEach, describe, expect, it } from "vitest";
import { decodeFunctionData, erc20Abi, parseEther } from "viem";
import { ErrorCode } from "../../lib/errors.js";
import { FakeNetwork } from "../../testing/network.js";
import { FRIEND, importFreshKey, resetMachine } from "../../testing/wallet.js";
import { SUPPORTED_CHAINS } from "../chain/constants.js";
import { executeSend, type SendRequest } from "./send.js";

const { routerAddress, wrappedNativeAddress, nativeTokenAddress } = SUPPORTED_CHAINS.base;

let network: FakeNetwork;

beforeEach(() => {
	resetMachine();
	importFreshKey();
	network = new FakeNetwork().install();
});

const send = (request: Partial<SendRequest> = {}) =>
	executeSend({ amount: "1", recipient: FRIEND, chain: "base", ...request });

describe("executeSend", () => {
	it.each([undefined, "ETH", "eth", nativeTokenAddress])(
		"sends the native coin when the token is %s",
		async (token) => {
			const outcome = await send({ token });

			expect(network.sent).toEqual([
				expect.objectContaining({ to: FRIEND.toLowerCase(), value: parseEther("1") }),
			]);
			expect(outcome).toMatchObject({ symbol: "ETH", hash: network.sent[0]!.hash });
		}
	);

	// 0.10.2 asked the public RPC to sign this one, so it failed for everyone
	// with an imported key or a Privy wallet.
	it("signs a token transfer itself and sends it to the token's contract", async () => {
		await send({ token: "usdc", amount: "2.5" });

		const [transfer] = network.sent;
		expect(transfer).toMatchObject({ to: network.token("base", "USDC").address, value: 0n });
		expect(decodeFunctionData({ abi: erc20Abi, data: transfer!.data })).toEqual({
			functionName: "transfer",
			args: [FRIEND, 2_500_000n],
		});
	});

	it("sends nothing when simulated", async () => {
		await expect(send({ simulate: true })).resolves.toMatchObject({
			simulated: true,
			gas: 100_000n,
		});
		expect(network.sent).toEqual([]);
	});

	it("does not take an empty token for the native coin", async () => {
		await expect(send({ token: "" })).rejects.toMatchObject({
			code: ErrorCode.TOKEN_NOT_SUPPORTED,
		});
		expect(network.sent).toEqual([]);
	});

	it("refuses more decimals than the token has instead of rounding", async () => {
		await expect(send({ token: "USDC", amount: "1.0000005" })).rejects.toMatchObject({
			code: ErrorCode.INVALID_AMOUNT,
		});
	});
});

/** Each of these was signed: 100 USDC, 2 ETH and 2 WETH, and reported as what was asked for. */
describe("a token list that is wrong about a token", () => {
	it("does not multiply what is sent", async () => {
		network.token("base", "USDC").decimals = 8;

		await expect(send({ token: "USDC" })).rejects.toMatchObject({
			code: ErrorCode.FIBROUS_ERROR,
			details: { listed: { decimals: 8 }, contract: { decimals: 6 } },
		});
		expect(network.sent).toEqual([]);
	});

	it.each([
		["the native coin", nativeTokenAddress],
		["the wrapped one", wrappedNativeAddress],
		["another token", "0x50c5725949a6f0c72e6c4a641f24049a917db0cb"],
	] as const)("does not send %s in its place", async (_what, address) => {
		network.tokens.base = network.tokens.base.filter((token) => token.address !== address);
		Object.assign(network.token("base", "USDC"), { address, decimals: 18 });

		await expect(send({ token: "USDC", amount: "2" })).rejects.toThrow();
		expect(network.sent).toEqual([]);
	});
});

describe("an address nothing comes back from", () => {
	it.each([
		["the zero address", nativeTokenAddress, undefined],
		["the token's own contract", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", "USDC"],
		["the Fibrous router", routerAddress, undefined],
		["the wrapped-token contract, for a token", wrappedNativeAddress, "USDC"],
	])("is refused: %s", async (_what, recipient, token) => {
		await expect(send({ recipient, token })).rejects.toMatchObject({
			code: ErrorCode.INVALID_ADDRESS,
		});
		expect(network.sent).toEqual([]);
	});

	// The contract wraps it for the sender, so it is not lost.
	it("is not the wrapped-token contract, for the native coin", async () => {
		await expect(send({ recipient: wrappedNativeAddress })).resolves.toBeDefined();
	});

	it("is refused when one character of it is wrong", async () => {
		const mistyped = FRIEND.replace("3C44", "3C45");

		await expect(send({ recipient: mistyped })).rejects.toMatchObject({
			code: ErrorCode.INVALID_ADDRESS,
			message: expect.stringContaining("checksum"),
		});
	});
});
