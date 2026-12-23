import { beforeEach, describe, expect, it } from "vitest";
import type { Address } from "viem";
import { fibx, fibxJson, screen } from "../testing/cli.js";
import { FakeNetwork, replacementOf, RpcFailure } from "../testing/network.js";
import { FRIEND, importFreshKey, resetMachine } from "../testing/wallet.js";
import { ErrorCode } from "./errors.js";

let network: FakeNetwork;
let wallet: Address;

beforeEach(() => {
	resetMachine();
	wallet = importFreshKey();
	network = new FakeNetwork().install();
});

/** What every command that sends a transaction does with its hash and its receipt. */
describe.each([
	["trade 1 ETH USDC", "Swap"],
	["trade 1 ETH WETH", "Wrap"],
	["trade 1 WETH ETH", "Unwrap"],
	[`send 1 ${FRIEND}`, "Transfer"],
	["revoke USDC", "Revocation"],
])("fibx %s", (line, what) => {
	const args = line.split(" ");
	/** With something to revoke each time. */
	const approve = () => network.allow("base", "USDC", wallet, "router", 5n);
	beforeEach(approve);
	/** The hash that landed, wherever a command puts it. */
	const landed = (data: Record<string, unknown>) =>
		(data.revoked as Record<string, unknown>[] | undefined)?.[0] ?? data;

	// Agents run this under a time limit shorter than a slow block. Killed
	// while it waits, it has to have said what is out there.
	it("prints the hash before it waits for the receipt", async () => {
		const printed: boolean[] = [];
		network.on("eth_getTransactionReceipt", ([hash], _chain, next) => {
			printed.push(screen.stderr.includes(String(hash)));
			return next();
		});

		const { stderr, exitCode } = await fibx(...args);

		expect(stderr).toMatch(new RegExp(`${what} sent.*${network.sent[0]!.hash}`));
		expect(new Set(printed)).toEqual(new Set([true]));
		expect(exitCode).toBe(0);
	});

	it("fails when it reverted, and does not call it confirmed", async () => {
		network.outcome = () => "reverted";

		const plain = await fibx(...args);
		const json = await fibxJson(...args);

		expect(plain.stdout + plain.stderr + json.stderr).not.toMatch(/confirmed|revoked/);
		expect(plain.stderr).toContain("reverted");
		expect(plain.exitCode).toBe(1);
		expect(json.data).toMatchObject({
			error: true,
			code: ErrorCode.TX_REVERTED,
			details: { txHash: network.sent[1]!.hash },
		});
		expect(json.exitCode).toBe(1);
	});

	// "Failed" would be read as "do it again", which pays twice.
	it("exits 3 when it cannot find out, and says that it may still land", async () => {
		network.on("eth_getTransactionReceipt", () => {
			throw new RpcFailure(-32000, "still syncing");
		});

		const plain = await fibx(...args);
		approve();
		const json = await fibxJson(...args);

		expect(plain.stderr).toContain("may still");
		expect(plain.stderr).not.toMatch(/failed/i);
		expect(plain.exitCode).toBe(3);
		expect(json.data).toMatchObject({
			code: ErrorCode.TX_UNCONFIRMED,
			message: expect.stringContaining("may still"),
			details: { txHash: network.sent[1]!.hash },
		});
		expect(json.exitCode).toBe(3);
	});

	// The hash that was sent never lands, so neither may the link go there.
	it("reports the hash that landed when the wallet sped it up", async () => {
		network.outcome = () => "sped-up";

		const { data, exitCode } = await fibxJson(...args);

		const hash = replacementOf(network.sent[0]!.hash);
		expect(landed(data)).toMatchObject({
			txHash: hash,
			explorer: `https://basescan.org/tx/${hash}`,
		});
		expect(exitCode).toBe(0);
	});

	it("fails when it was cancelled in the wallet", async () => {
		network.outcome = () => "cancelled";

		const { data, exitCode } = await fibxJson(...args);

		expect(data).toMatchObject({
			code: ErrorCode.TX_REPLACED,
			details: { replacedBy: replacementOf(network.sent[0]!.hash) },
		});
		expect(exitCode).toBe(1);
	});
});

describe("a broadcast whose reply is lost", () => {
	it("exits 3 as well, with the hash to ask about", async () => {
		network.on("eth_sendRawTransaction", () => {
			throw new RpcFailure(-32603, "upstream timed out");
		});

		const { data, stderr, exitCode } = await fibxJson("send", "1", FRIEND);

		expect(data).toMatchObject({
			code: ErrorCode.TX_UNCONFIRMED,
			details: { txHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) },
		});
		expect(stderr).not.toMatch(/failed/i);
		expect(exitCode).toBe(3);
	});
});
