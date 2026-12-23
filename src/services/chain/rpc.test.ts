import { beforeEach, describe, expect, it } from "vitest";
import { FakeNetwork, RpcFailure } from "../../testing/network.js";
import { FRIEND } from "../../testing/wallet.js";
import { SUPPORTED_CHAINS } from "./constants.js";
import { getPublicClient } from "./rpc.js";

const BASE = SUPPORTED_CHAINS.base;
const [FIRST, SECOND, THIRD] = BASE.rpcUrls.map((url) => new URL(url).host) as [
	string,
	string,
	string,
];

let network: FakeNetwork;
/** Which endpoint answered each request, in order. */
let asked: string[];

/** A client of its own per test: what one learnt about its endpoints is kept. */
let unique = 0;
const client = () =>
	getPublicClient({ ...BASE, rpcUrls: BASE.rpcUrls.map((url) => `${url}/${unique}`) });

beforeEach(() => {
	unique += 1;
	network = new FakeNetwork().install();
	asked = [];
	const { fetch } = globalThis;
	globalThis.fetch = (input, init) => {
		asked.push(new URL(input instanceof Request ? input.url : input).host);
		return fetch(input, init);
	};
});

describe("a client with several endpoints", () => {
	it("asks only the first while it answers", async () => {
		await client().getBlockNumber({ cacheTime: 0 });

		expect(asked).toEqual([FIRST]);
	});

	it("moves on when one is down, and stays with the one that answered", async () => {
		network.down.add(FIRST);
		const base = client();

		await base.getChainId();
		await base.getGasPrice();

		expect(asked).toEqual([FIRST, SECOND, SECOND]);
	});

	// A revert is an answer. Asking the next endpoint would only trade it for a
	// second one, and for a broadcast it would hide "nonce too low".
	it("takes a node's refusal as the answer", async () => {
		network.on("eth_estimateGas", () => {
			throw new RpcFailure(3, "execution reverted");
		});

		await expect(client().estimateGas({ to: BASE.routerAddress })).rejects.toThrow();
		expect(asked).toEqual([FIRST]);
	});

	// Base's own endpoint throttles with a JSON-RPC body, which looks like an
	// answer from the node: the other two were never asked.
	it.each([
		["HTTP 429 with a JSON-RPC body", { status: 429 }, -32016],
		["HTTP 200 with the code in the body", { status: 200 }, 429],
		["HTTP 503 with a JSON-RPC body", { status: 503 }, -32000],
	])("moves on when throttled: %s", async (_how, init, code) => {
		const { fetch } = globalThis;
		globalThis.fetch = async (input, options) => {
			const answer = await fetch(input, options);
			if (asked.at(-1) !== FIRST) return answer;
			const { id } = (await answer.json()) as { id: number };
			const error = { code, message: "over rate limit" };
			return Response.json({ jsonrpc: "2.0", id, error }, init);
		};

		await expect(client().getChainId()).resolves.toBe(8453);
		expect(asked).toEqual([FIRST, SECOND]);
	});

	// Seen on live endpoints. Each looked like a node's own answer, and the other
	// two were never asked.
	it.each([
		["has no node to ask (dRPC)", 12, "Can't route your request to suitable provider"],
		["wants to be paid for the method (Tatum)", -16401, "Available on paid plans only"],
		["gave up on its node (Alchemy)", -32000, "Unable to complete request at this time."],
		["has an internal error", -32603, "upstream timed out"],
	])("moves on when the endpoint %s", async (_what, code, message) => {
		network.on("eth_estimateGas", (_params, _chain, next, host) => {
			if (host === FIRST) throw new RpcFailure(code, message);
			return next();
		});

		await expect(client().estimateGas({ to: FRIEND })).resolves.toBeGreaterThan(0n);
		expect(asked).toEqual([FIRST, SECOND]);
	});

	it.each([
		["Base", -32003, "EVM error: OutOfFunds"],
		["Monad", -32000, "insufficient balance"],
		["geth", -32000, "insufficient funds for gas * price + value: have 0 want 1"],
		["geth, simulating", -38014, "insufficient funds for gas * price + value: have 0 want 1"],
	])("does not look elsewhere for the balance that %s misses", async (_node, code, message) => {
		network.on("eth_estimateGas", () => {
			throw new RpcFailure(code, message);
		});

		await expect(client().estimateGas({ to: FRIEND })).rejects.toThrow();
		expect(asked).toEqual([FIRST]);
	});

	it("looks elsewhere for a method one endpoint lacks, without leaving it", async () => {
		network.on("eth_simulateV1", () => {
			if (asked.at(-1) === FIRST) throw new RpcFailure(-32601, "no such method");
			return "0x1";
		});
		const base = client();

		await base.request({ method: "eth_simulateV1" as never });
		await base.getChainId();

		expect(asked).toEqual([FIRST, SECOND, FIRST]);
	});

	it("gives up after two rounds, with the last failure", async () => {
		for (const host of [FIRST, SECOND, THIRD]) network.down.add(host);

		await expect(client().getChainId()).rejects.toThrow(/fetch failed|HTTP request failed/);
		expect(asked).toHaveLength(6);
	});
});
