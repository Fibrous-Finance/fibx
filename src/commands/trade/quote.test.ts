import { execFileSync } from "node:child_process";
import { beforeEach, describe, expect, it } from "vitest";
import { decodeFunctionData, parseUnits, type Address } from "viem";
import { SUPPORTED_CHAINS } from "../../services/chain/constants.js";
import { fibx } from "../../testing/cli.js";
import { FakeNetwork } from "../../testing/network.js";
import { importFreshKey, resetMachine } from "../../testing/wallet.js";

let network: FakeNetwork;

beforeEach(() => {
	resetMachine();
	importFreshKey();
	network = new FakeNetwork().install();
});

/** The command a quote ends with, as the words a shell makes of it when it is pasted. */
async function commandAfter(...args: string[]): Promise<string[]> {
	const { stdout } = await fibx("quote", ...args);
	const [, command] = /To execute: fibx (.+)$/m.exec(stdout) ?? [];
	const script = `set -- ${command}; printf '%s\\0' "$@"`;
	return execFileSync("/bin/sh", ["-c", script], { encoding: "utf-8" }).split("\0").slice(0, -1);
}

/** What the router was told to take and to give at least. */
function lastSwap() {
	const { chain, data } = network.sent.at(-1)!;
	const { functionName, args } = decodeFunctionData({
		abi: SUPPORTED_CHAINS[chain].routerAbi,
		data,
	});
	if (functionName !== "swap") throw new Error(`the router was asked for ${functionName}`);
	return { chain, ...args[0] };
}

describe("the command under a quote", () => {
	it("is the swap that was quoted, down to its floor", async () => {
		const command = await commandAfter("1", "ETH", "USDC");
		expect(command).toEqual(["trade", "1", "ETH", "USDC", "--min-received", "1990"]);

		// Whoever pastes it a minute later gets these terms, or no swap.
		network.impact = -1;
		await expect(fibx(...command)).resolves.toMatchObject({ exitCode: 0 });
		network.impact = 1;
		await expect(fibx(...command)).resolves.toMatchObject({ exitCode: 1 });
		expect(network.sent).toHaveLength(1);
	});

	// Without them it ran on Base, or at half a percent.
	it("has the chain and the slippage of the quote", async () => {
		const command = await commandAfter("100", "MON", "BTC.b", "-c", "monad", "-s", "3");

		await fibx(...command);

		expect(lastSwap()).toMatchObject({
			chain: "monad",
			amount_in: parseUnits("100", 18),
			// 0.0000125 BTC.b, less 3%.
			min_received: 1213n,
		});
	});

	// Two contracts can share a symbol, and then it is no way to name one.
	it("names a token by its address where the quote did", async () => {
		const other: Address = "0x1111111111111111111111111111111111111111";
		network.tokens.base.push({ ...network.token("base", "DAI"), address: other });

		const command = await commandAfter("1", "ETH", other);
		await fibx(...command);

		expect(lastSwap()).toMatchObject({ token_out: other });
	});

	it("is a plain wrap for a wrap", async () => {
		await expect(commandAfter("1", "ETH", "WETH")).resolves.toEqual([
			"trade",
			"1",
			"ETH",
			"WETH",
		]);
	});

	// A token's name is up to whoever deployed it, and this is there to be pasted.
	it("does not run what a token calls itself", async () => {
		const symbol = "$(echo PWNED)';`id`";
		network.token("base", "DAI").symbol = symbol;

		await expect(commandAfter("1", "ETH", symbol)).resolves.toEqual([
			"trade",
			"1",
			"ETH",
			symbol,
			"--min-received",
			"1990",
		]);
	});
});

describe("fibx quote", () => {
	it("works without a wallet and signs nothing", async () => {
		resetMachine();

		const { stdout, exitCode } = await fibx("quote", "1", "ETH", "USDC");

		expect(stdout).toMatch(/output +~2000 USDC/);
		expect(stdout).toMatch(/minReceived +1990 USDC/);
		expect(exitCode).toBe(0);
		expect(network.sent).toEqual([]);
	});

	// Never "0.00%": that is a claim about a price that nobody has.
	it("says that the price impact is unknown when it is", async () => {
		network.token("base", "USDC").price = undefined;

		const { stdout } = await fibx("quote", "1", "ETH", "USDC");

		expect(stdout).toMatch(/priceImpact +unknown/);
	});
});
