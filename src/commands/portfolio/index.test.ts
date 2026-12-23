import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseEther } from "viem";
import { FakeAave } from "../../testing/aave.js";
import { FakeNetwork } from "../../testing/network.js";
import { importTestKey, resetMachine, WALLET } from "../../testing/wallet.js";
import { portfolioCommand } from "./index.js";

let network: FakeNetwork;
let aave: FakeAave;
let stdout: string[];

beforeEach(() => {
	resetMachine();
	importTestKey();
	network = new FakeNetwork().install();
	network.native = 0n;
	aave = new FakeAave(network, WALLET);
	aave.native = parseEther("1");
	stdout = [];
	vi.spyOn(console, "log").mockImplementation((line = "") => void stdout.push(String(line)));
	vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
	vi.restoreAllMocks();
	process.exitCode = undefined;
});

describe("fibx portfolio", () => {
	it("prints the total as the total when nothing is missing", async () => {
		aave.supply("USDC", "1000").owe("GHO", "0.001");

		await portfolioCommand({ json: false });

		const text = stdout.join("\n");
		expect(text).toMatch(/supplied\s+\$1,000\.00/);
		// Dust, and still a debt: it is what blocks a full withdrawal.
		expect(text).toMatch(/debt\s+<\$0\.01/);
		expect(text).toMatch(/totalPortfolioUsd\s+\$3,000\.00/);
		expect(text).not.toContain("Missing");
	});

	it("never prints a partial total as the total", async () => {
		delete network.token("base", "DAI").price;
		network.hold("base", "DAI", WALLET, parseEther("70"));

		await portfolioCommand({ json: false });

		const text = stdout.join("\n");
		expect(text).toMatch(/DAI\s+70\s+no price/);
		expect(text).not.toContain("totalPortfolioUsd");
		expect(text).toMatch(/partialTotalUsd\s+\$2,000\.00/);
		expect(text).toContain("base: No current price for DAI.");
	});

	it("carries the same warning in the JSON", async () => {
		delete network.token("base", "DAI").price;
		network.hold("base", "DAI", WALLET, parseEther("70"));

		await portfolioCommand({ json: true });

		expect(JSON.parse(stdout.join("\n"))).toMatchObject({
			totalUsd: 2_000,
			incomplete: [{ source: "base" }],
		});
	});
});
