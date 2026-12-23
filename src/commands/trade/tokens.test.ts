import { beforeEach, describe, expect, it } from "vitest";
import { fibx, fibxJson } from "../../testing/cli.js";
import { FakeNetwork } from "../../testing/network.js";
import { resetMachine } from "../../testing/wallet.js";

let network: FakeNetwork;

beforeEach(() => {
	resetMachine();
	network = new FakeNetwork().install();
});

async function symbols(...args: string[]) {
	const { data } = await fibxJson("tokens", ...args);
	return (data.tokens as { symbol: string }[]).map(({ symbol }) => symbol);
}

describe("fibx tokens", () => {
	it("lists the chain's tokens by symbol", async () => {
		await expect(symbols()).resolves.toEqual(["DAI", "ETH", "USDC", "WETH"]);
		await expect(symbols("--chain", "monad")).resolves.toEqual(["BTC.b", "MON", "WMON"]);
	});

	it.each([
		["a symbol", "weTH", ["WETH"]],
		["a name", "ether", ["ETH", "WETH"]],
		["an address", "0x833589FCD6", ["USDC"]],
		["nothing there is", "doge", []],
	])("looks for %s", async (_what, query, found) => {
		await expect(symbols(query)).resolves.toEqual(found);
	});

	// toFixed printed the second as $0.00, toPrecision as $1.23450e-9, and a
	// missing one is not worth nothing.
	it.each([
		[80_000, "$80,000 "],
		[0.0000000012345, "$0.0000000012345 "],
		[undefined, "unknown "],
	])("shows a price of %s as %s", async (price, shown) => {
		network.token("base", "DAI").price = price;

		const { stdout } = await fibx("tokens", "dai");

		expect(stdout).toContain("1 token on base");
		expect(stdout).toMatch(/^ {2}DAI .+$/m);
		expect(/^ {2}DAI .+$/m.exec(stdout)![0]).toContain(shown);
	});
});
