import { beforeEach, describe, expect, it } from "vitest";
import { FakeNetwork } from "../../testing/network.js";
import { resetMachine } from "../../testing/wallet.js";
import { amountKey, tokenKey } from "./same-request.js";

let network: FakeNetwork;

beforeEach(() => {
	resetMachine();
	network = new FakeNetwork().install();
});

describe("one amount", () => {
	it.each([
		["0.5", "0.50"],
		["0.5", ".5"],
		["0.5", "00.500"],
		["100", "100.0"],
		["100", "0100."],
	])("is %s as well as %s", (a, b) => {
		expect(amountKey(a)).toBe(amountKey(b));
	});

	it.each([
		["1", "10"],
		["1", "0.1"],
		["1.01", "1.1"],
		["0.1", "0.01"],
		["max", "1"],
	])("is not %s and %s", (a, b) => {
		expect(amountKey(a)).not.toBe(amountKey(b));
	});
});

describe("one token", () => {
	it("is its symbol, however it is written, and its address", async () => {
		const { address } = network.token("base", "USDC");
		const keys = await Promise.all(
			["USDC", "usdc", address, address.toUpperCase().replace("0X", "0x")].map((token) =>
				tokenKey(token, "base")
			)
		);

		expect(new Set(keys).size).toBe(1);
	});

	it("is the native coin when none is named", async () => {
		await expect(tokenKey(undefined, "base")).resolves.toBe(await tokenKey("eth", "base"));
	});

	// Under its symbol it would not be the same as under its address, which is what
	// it is once the list is back, and the second call would pay again.
	it("fails when there is no list to look in", async () => {
		network.down.add("graph.fibrous.finance");

		await expect(tokenKey("USDC", "base")).rejects.toThrow("Failed to fetch tokens");
		await expect(tokenKey("ETH", "base")).resolves.toBe(await tokenKey(undefined, "base"));
	});
});
