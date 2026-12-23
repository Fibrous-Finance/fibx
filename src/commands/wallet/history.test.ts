import { appendFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { activityPath } from "../../services/activity/log.js";
import { fibx, fibxJson } from "../../testing/cli.js";
import { FakeNetwork, RpcFailure } from "../../testing/network.js";
import { FRIEND, importFreshKey, resetMachine } from "../../testing/wallet.js";

let network: FakeNetwork;

beforeEach(() => {
	resetMachine();
	const wallet = importFreshKey();
	network = new FakeNetwork().install().hold("base", "USDC", wallet, 1_000_000_000n);
});

/** What `fibx history` lists, as "action chain". */
async function listed(...args: string[]) {
	const { data } = await fibxJson("history", ...args);
	const transactions = data.transactions as Record<string, string>[];
	expect(data.count).toBe(transactions.length);
	return transactions.map(({ action, chain }) => `${action} ${chain}`);
}

describe("fibx history", () => {
	it("lists every transaction with its hash, newest first", async () => {
		await fibx("send", "0.5", FRIEND);
		await fibx("trade", "100", "USDC", "DAI", "--approve-max");

		const { data } = await fibxJson("history");

		const [transfer, approval, swap] = network.sent.map(({ hash }) => hash);
		expect(data.transactions).toMatchObject([
			{ action: "swap", amount: "100", token: "USDC", txHash: swap },
			{ action: "approve", amount: "unlimited", token: "USDC", txHash: approval },
			{ action: "send", amount: "0.5", token: "ETH", recipient: FRIEND, txHash: transfer },
		]);
	});

	// Every other command means Base when no chain is given.
	it("covers every chain unless it is given one", async () => {
		await fibx("send", "1", FRIEND);
		await fibx("send", "1", FRIEND, "--chain", "monad");

		await expect(listed()).resolves.toEqual(["send monad", "send base"]);
		await expect(listed("--chain", "base")).resolves.toEqual(["send base"]);
		await expect(listed("--chain", "hyperevm")).resolves.toEqual([]);
	});

	it("stops at --limit", async () => {
		await fibx("send", "1", FRIEND);
		await fibx("trade", "1", "ETH", "USDC");

		await expect(listed("-n", "1")).resolves.toEqual(["swap base"]);
	});

	it.each(["0", "-1", "2.5", "all", ""])("does not take %j for a limit", async (limit) => {
		const { stderr, exitCode } = await fibx("history", `--limit=${limit}`);

		expect(stderr).toContain("--limit must be a whole number above zero");
		expect(exitCode).toBe(2);
	});

	it("leaves out what was refused before it was signed", async () => {
		network.on("eth_estimateGas", () => {
			throw new RpcFailure(3, "execution reverted");
		});

		await fibx("send", "1", FRIEND);

		const { stdout, exitCode } = await fibx("history");
		expect(stdout).toContain("FibX has signed nothing on this machine yet.");
		expect(exitCode).toBe(0);
	});

	// It says what was signed, and "signed" gets read as "done".
	it("points to where the outcome is", async () => {
		await fibx("send", "1", FRIEND);

		const { stdout } = await fibx("history");

		expect(stdout).toContain(network.sent[0]!.hash);
		expect(stdout).toMatch(/not necessarily confirmed: fibx tx-status <hash>/);
	});

	it("fails when the record is damaged, rather than showing half of it", async () => {
		await fibx("send", "1", FRIEND);
		appendFileSync(activityPath(), '{"id": "cut o\n');

		const { data, exitCode } = await fibxJson("history");

		expect(data).toMatchObject({ error: true });
		expect(exitCode).toBe(1);
	});
});
