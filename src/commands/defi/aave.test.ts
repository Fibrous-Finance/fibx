import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Address } from "viem";
import { FakeAave } from "../../testing/aave.js";
import { fibxJson } from "../../testing/cli.js";
import { FakeNetwork } from "../../testing/network.js";
import { importFreshKey, importTestKey, resetMachine } from "../../testing/wallet.js";
import { aaveCommand, type AaveOptions } from "./aave.js";

let network: FakeNetwork;
let aave: FakeAave;
let wallet: Address;
let stdout: string[];
let stderr: string[];

beforeEach(() => {
	resetMachine();
	wallet = importFreshKey();
	network = new FakeNetwork().install();
	aave = new FakeAave(network, wallet);
	stdout = [];
	stderr = [];
	vi.spyOn(console, "log").mockImplementation((line = "") => void stdout.push(String(line)));
	vi.spyOn(console, "error").mockImplementation((line = "") => void stderr.push(String(line)));
	process.exitCode = undefined;
});

afterEach(() => {
	vi.restoreAllMocks();
	process.exitCode = undefined;
});

const run = (action: string, amount?: string, token?: string, opts: Partial<AaveOptions> = {}) =>
	aaveCommand(action, amount, token, { chain: "base", json: false, ...opts });
/** Everything on stdout, which has to be one document. */
const json = () => JSON.parse(stdout.join("\n")) as Record<string, unknown>;

describe("fibx aave --chain", () => {
	// It was ignored: `aave supply 1 ETH --chain monad` moved funds on Base.
	it.each(["status", "markets", "supply 1 ETH"])("refuses %s on another chain", async (line) => {
		const { data, exitCode } = await fibxJson("aave", ...line.split(" "), "--chain", "monad");

		expect(data).toMatchObject({ error: true, code: "UNSUPPORTED_CHAIN" });
		expect(exitCode).toBe(2);
		expect(network.requests).toEqual([]);
	});

	it("takes base in any case", async () => {
		await run("markets", undefined, undefined, { chain: "Base", json: true });

		expect(process.exitCode).toBeUndefined();
	});
});

describe("fibx aave supply", () => {
	it("leaves each hash on stderr before it waits for the receipt", async () => {
		aave.hold("USDC", "100");
		const receiptsAsked: number[] = [];
		vi.mocked(console.error).mockImplementation((line = "") => {
			stderr.push(String(line));
			if (!String(line).includes("sent: 0x")) return;
			receiptsAsked.push(
				network.requests.filter((r) => r === "rpc eth_getTransactionReceipt").length
			);
		});

		await run("supply", "100", "USDC", { json: true });

		const [approve, supply] = network.sent.map(({ hash }) => hash);
		const hashes = stderr.filter((line) => line.includes("sent: 0x"));
		expect(hashes).toEqual([
			expect.stringContaining(`Approval sent: ${approve}`),
			expect.stringContaining(`Supply sent: ${supply}`),
		]);
		expect(receiptsAsked).toEqual([0, 1]);
	});

	it("prints one JSON document on stdout, the same as the MCP tool's", async () => {
		aave.hold("USDC", "100");

		await run("supply", "100", "USDC", { json: true });

		expect(json()).toMatchObject({
			status: "confirmed",
			action: "supply",
			amount: "100",
			token: "USDC",
			txHash: network.sent[1]!.hash,
			steps: [{ step: "approve" }, { step: "supply" }],
		});
	});

	it("prints one JSON document when it fails, too", async () => {
		await run("supply", "100", "USDC", { json: true });

		expect(json()).toMatchObject({ error: true, code: "INSUFFICIENT_FUNDS" });
		expect(process.exitCode).toBe(1);
	});

	it("sends nothing with --simulate", async () => {
		await run("supply", "1", "ETH", { simulate: true });

		expect(stdout.join("\n")).toMatch(/SIMULATION[^]*1 ETH into WETH[^]*wrap, approve, supply/);
		expect(network.sent).toEqual([]);
	});

	it("reports an expired session instead of trying to sign with it", async () => {
		const lapsed = Buffer.from(JSON.stringify({ exp: 1 })).toString("base64url");
		importTestKey({ type: "privy", privateKey: undefined, userJwt: `x.${lapsed}.x` });

		await run("supply", "1", "ETH", { json: true });

		expect(json()).toMatchObject({ code: "SESSION_EXPIRED" });
	});
});

describe("fibx aave borrow", () => {
	it("comes near liquidation only with --accept-risk", async () => {
		aave.supply("WETH", "1").owe("USDC", "1300");

		await run("borrow", "250", "USDC");
		expect(stderr.join("\n")).toContain("--accept-risk");
		expect(network.sent).toEqual([]);

		await run("borrow", "250", "USDC", { acceptRisk: true });
		expect(network.sent).toHaveLength(1);
		expect(stdout.join("\n")).toContain("an ordinary price move can take it there");
	});
});

describe("fibx aave with something missing", () => {
	it.each([
		["sell 1 ETH", "Unknown action: sell"],
		["supply", "fibx aave supply 100 USDC"],
		["repay max", "fibx aave repay 100 USDC"],
	])("is a wrong command line: %s", async (line, message) => {
		const { data, exitCode } = await fibxJson("aave", ...line.split(" "));

		expect(data).toMatchObject({
			code: "VALIDATION_ERROR",
			message: expect.stringContaining(message),
		});
		expect(exitCode).toBe(2);
	});
});

describe("fibx aave status", () => {
	it("shows supplies that are not collateral, and units without a dollar sign", async () => {
		aave.supply("USDC", "50152.5").supply("WETH", "1").owe("cbBTC", "0.01");

		await run("status");

		const text = stdout.join("\n");
		expect(text).toMatch(/USDC\s+50,152\.5\s+\$50,152\.50\s+no/);
		expect(text).toMatch(/WETH\s+1\s+\$2,000\.00\s+yes/);
		// A debt of 568.8 WETH used to print as "$568.8".
		expect(text).toMatch(/cbBTC\s+0\.01\s+\$500\.00/);
	});

	it("says so when there is nothing", async () => {
		await run("status");

		expect(stdout.join("\n")).toContain("Nothing supplied and nothing borrowed");
	});
});

describe("fibx aave markets", () => {
	it("marks what cannot be borrowed and what is closed", async () => {
		aave.market("GHO").frozen = true;

		await run("markets");

		const text = stdout.join("\n");
		expect(text).toMatch(/cbETH\s+2\.02%\s+—/);
		expect(text).toMatch(/GHO.*frozen/);
	});

	it("keeps the list a list with --json", async () => {
		await run("markets", undefined, undefined, { json: true });

		expect(JSON.parse(stdout.join("\n"))).toHaveLength(5);
	});
});
