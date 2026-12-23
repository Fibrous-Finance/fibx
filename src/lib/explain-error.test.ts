import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	createPublicClient,
	createWalletClient,
	custom,
	encodeErrorResult,
	http,
	parseAbi,
	type Hex,
} from "viem";
import { ErrorCode, FibxError } from "./errors.js";
import { explainError, rawErrorText } from "./explain-error.js";
import { getChainConfig } from "../services/chain/constants.js";
import { FakeNetwork, RpcFailure } from "../testing/network.js";
import { FRIEND, WALLET } from "../testing/wallet.js";

/**
 * Every error here is the one viem throws for a call that failed, not a class
 * built by hand: what they look like changes between releases of viem, and
 * reading them wrong is how a revert came to be reported as "please retry".
 */
const HASH: Hex = `0x${"a".repeat(64)}`;
/** Calldata with every status in it that the old dictionary looked for. */
const DATA: Hex = "0x50250350442950042900502503504429";

/** An endpoint whose path is its key, as every paid provider's is. */
const KEY = "a1B2c3D4e5F6a7B8c9D0e1F2a3B4c5D6";
const HOST = "rpc.example";

let network: FakeNetwork;

beforeEach(() => {
	network = new FakeNetwork().install();
	network.hosts.set(HOST, "base");
});

const client = () =>
	createPublicClient({ transport: http(`https://${HOST}/v2/${KEY}`, { retryCount: 0 }) });

/** The node reads the request and says no. */
function refuse(method: string, code: number, message: string, data?: Hex): void {
	network.on(method, () => {
		throw new RpcFailure(code, message, data);
	});
}

/** The endpoint answers over HTTP without having done anything. */
function respond(status: number, body: string): void {
	vi.stubGlobal("fetch", () => Promise.resolve(new Response(body, { status })));
}

async function errorOf(work: Promise<unknown>): Promise<unknown> {
	try {
		await work;
	} catch (error) {
		return error;
	}
	throw new Error("the call did not fail");
}

const readBalance = () => client().getBalance({ address: WALLET });
const simulate = () => client().estimateGas({ account: WALLET, to: FRIEND, value: 1n, data: DATA });
const read = () =>
	client().readContract({
		address: FRIEND,
		abi: parseAbi(["function paused() view returns (bool)", "error EnforcedPause()"]),
		functionName: "paused",
	});

describe("a transaction the contract would refuse", () => {
	it.each([
		["ERC20: transfer amount exceeds balance", ErrorCode.INSUFFICIENT_FUNDS],
		["Dai/insufficient-balance", ErrorCode.INSUFFICIENT_FUNDS],
		["ERC20: insufficient allowance", ErrorCode.SIMULATION_FAILED],
		["Dai/insufficient-allowance", ErrorCode.SIMULATION_FAILED],
		["MinReceivedAmountNotReached()", ErrorCode.PRICE_MOVED],
	])("%s is %s", async (reason, code) => {
		refuse("eth_estimateGas", 3, `execution reverted: ${reason}`);

		expect(explainError(await errorOf(simulate()))).toMatchObject({ code });
	});

	it("is told with the contract's own words where FibX has none", async () => {
		refuse("eth_estimateGas", 3, "execution reverted: Trading not open.");

		expect(explainError(await errorOf(simulate()))).toEqual({
			code: ErrorCode.SIMULATION_FAILED,
			message: "The transaction would revert: Trading not open.",
		});
	});

	/**
	 * `/502/` and `/429/` used to be looked for in the message, which carries the
	 * calldata: two reverts out of three came back as "RPC server error, please
	 * retry".
	 */
	it("is a revert whatever digits its data holds", async () => {
		refuse("eth_estimateGas", 3, "execution reverted", `${DATA}429502503504`);

		expect(explainError(await errorOf(simulate()))).toEqual({
			code: ErrorCode.SIMULATION_FAILED,
			message: "The transaction would revert without giving a reason.",
		});
	});

	// "exceeds allowance" is about gas here. It read as a missing approval.
	it.each([
		["the balance pays for", 0, ErrorCode.INSUFFICIENT_FUNDS, /native balance does not cover/],
		["a block takes", 3_000_000, ErrorCode.SIMULATION_FAILED, /than one transaction may use/],
	])("is about gas when it needs more than %s", async (_what, allowed, code, said) => {
		refuse("eth_estimateGas", -32000, `gas required exceeds allowance (${allowed})`);

		expect(explainError(await errorOf(simulate()))).toEqual({
			code,
			message: expect.stringMatching(said),
		});
	});
});

describe("a contract that refuses to be read", () => {
	it("is not a transaction that would revert", async () => {
		refuse("eth_call", 3, "execution reverted");

		expect(explainError(await errorOf(read()))).toEqual({
			code: ErrorCode.SIMULATION_FAILED,
			message: "The contract refused the call without giving a reason.",
		});
	});

	it("is quoted by the name of its error", async () => {
		const abi = parseAbi(["error EnforcedPause()"]);
		refuse("eth_call", 3, "execution reverted", encodeErrorResult({ abi }));

		expect(explainError(await errorOf(read())).message).toBe(
			"The contract refused the call: EnforcedPause."
		);
	});

	// viem calls this one a revert as well, and FibX said that the swap would
	// fail when an endpoint had had a bad moment.
	it("is the endpoint's trouble when that had an internal error", async () => {
		refuse("eth_call", -32603, "Internal error");

		expect(explainError(await errorOf(read()))).toEqual({
			code: ErrorCode.RPC_ERROR,
			message: "The chain's RPC refused the request: Internal error.",
		});
	});

	it("is a revert when the internal error says that it is", async () => {
		refuse("eth_call", -32603, "execution reverted: Pausable: paused");

		expect(explainError(await errorOf(read()))).toMatchObject({
			code: ErrorCode.SIMULATION_FAILED,
			message: "The contract refused the call: Pausable: paused.",
		});
	});
});

describe("a transaction the node would not take", () => {
	it.each([
		[
			"insufficient funds for gas * price + value: balance 0, tx cost 502429",
			ErrorCode.INSUFFICIENT_FUNDS,
		],
		["insufficient balance", ErrorCode.INSUFFICIENT_FUNDS], // Monad
		["nonce too low: next nonce 502, tx nonce 429", ErrorCode.WALLET_ERROR],
		["max fee per gas less than block base fee: baseFee: 503", ErrorCode.WALLET_ERROR],
	])("%s is %s", async (message, code) => {
		refuse("eth_estimateGas", -32000, message);

		expect(explainError(await errorOf(simulate()))).toMatchObject({ code });
	});

	it("was rejected in the wallet", async () => {
		const wallet = createWalletClient({
			account: WALLET,
			chain: getChainConfig("base").viemChain,
			transport: custom({
				request: async ({ method }: { method: string }) => {
					if (method === "eth_chainId") return "0x2105";
					throw Object.assign(new Error("User denied"), { code: 4001 });
				},
			}),
		});

		expect(
			explainError(await errorOf(wallet.sendTransaction({ to: FRIEND, value: 1n })))
		).toEqual({
			code: ErrorCode.WALLET_REJECTED,
			message: "Rejected in the wallet. Nothing was sent.",
		});
	});

	it("names an address with a typo in it", async () => {
		const mistyped = FRIEND.replace("3C44", "3C45") as Hex;

		expect(
			explainError(await errorOf(client().estimateGas({ account: WALLET, to: mistyped })))
		).toMatchObject({ code: ErrorCode.INVALID_ADDRESS });
	});
});

describe("a transaction nobody knows", () => {
	it.each([
		["transaction", () => client().getTransaction({ hash: HASH })],
		["receipt", () => client().getTransactionReceipt({ hash: HASH })],
	])("has no %s", async (_what, look) => {
		expect(explainError(await errorOf(look()))).toMatchObject({
			code: ErrorCode.TX_NOT_FOUND,
		});
	});
});

describe("an endpoint that does not do its work", () => {
	it("is down when nobody answers", async () => {
		network.down.add(HOST);

		expect(explainError(await errorOf(readBalance()))).toEqual({
			code: ErrorCode.RPC_ERROR,
			message:
				"The chain's RPC did not answer. Check the connection, or set another endpoint.",
		});
	});

	it("is down when it takes too long", async () => {
		vi.stubGlobal(
			"fetch",
			(_url: string, { signal }: { signal: AbortSignal }) =>
				new Promise((_, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason as Error));
				})
		);
		vi.useFakeTimers();
		const failure = errorOf(readBalance());
		await vi.advanceTimersByTimeAsync(10_000);
		vi.useRealTimers();

		expect(explainError(await failure)).toMatchObject({
			code: ErrorCode.RPC_ERROR,
			message: expect.stringContaining("did not answer"),
		});
	});

	it("is down when a login page answers in its place", async () => {
		respond(200, "<html>Welcome to the airport</html>");

		expect(explainError(await errorOf(readBalance()))).toMatchObject({
			code: ErrorCode.RPC_ERROR,
		});
	});

	// "Did not answer" sends people to their router when it is the key.
	it("says which status it answered with", async () => {
		respond(401, "invalid api key");

		expect(explainError(await errorOf(readBalance()))).toMatchObject({
			code: ErrorCode.RPC_ERROR,
			message: expect.stringContaining("HTTP 401"),
		});
	});

	it.each([
		["over HTTP", () => respond(429, "slow down")],
		[
			// What mainnet.base.org sends.
			"over HTTP, with a JSON-RPC body",
			() =>
				respond(
					429,
					'{"jsonrpc":"2.0","id":1,"error":{"code":-32016,"message":"over rate limit"}}'
				),
		],
		["as EIP-1474 has it", () => refuse("eth_getBalance", -32005, "limit exceeded")],
		["as QuickNode has it", () => refuse("eth_getBalance", -32007, "15/second limit")],
		["as Alchemy has it", () => refuse("eth_getBalance", 429, "Too many requests")],
	])("is rate limiting, said %s", async (_how, limit) => {
		limit();

		expect(explainError(await errorOf(readBalance()))).toMatchObject({
			code: ErrorCode.RPC_ERROR,
			message: expect.stringContaining("rate limiting"),
		});
	});

	// viem's own summary was "Missing or invalid parameters. Double check you
	// have provided the correct parameters.", to somebody who asked for a balance.
	it("is quoted when it has a reason of its own", async () => {
		refuse("eth_getBalance", -32000, "header not found");

		expect(explainError(await errorOf(readBalance()))).toEqual({
			code: ErrorCode.RPC_ERROR,
			message: "The chain's RPC refused the request: header not found.",
		});
	});
});

/** People paste these into issues, and the MCP server hands them to a model. */
describe("the key in an endpoint's URL", () => {
	const page = `<pre>Cannot POST /v2/${KEY}</pre>`;

	it.each<[string, () => void, () => Promise<unknown>]>([
		["when it is down", () => network.down.add(HOST), readBalance],
		["when its error page repeats the path", () => respond(404, page), readBalance],
		["when it answers something else", () => respond(200, page), readBalance],
		[
			"when it says which key it does not like",
			() => refuse("eth_getBalance", -32000, `unknown key ${KEY}`),
			readBalance,
		],
		["for a read", () => refuse("eth_call", -32603, `no such key: ${KEY}`), read],
		["for a simulation", () => refuse("eth_estimateGas", 3, "execution reverted"), simulate],
		["for a lookup", () => {}, () => client().getTransaction({ hash: HASH })],
	])("does not survive %s", async (_when, breakIt, work) => {
		breakIt();

		const error = await errorOf(work());

		expect(explainError(error).message).not.toContain(KEY);
		expect(rawErrorText(error)).not.toContain(KEY);
	});

	it("leaves the host, which says whose endpoint it was", async () => {
		network.down.add(HOST);

		expect(rawErrorText(await errorOf(readBalance()))).toContain(`URL: https://${HOST}/…`);
	});
});

describe("an error of FibX's own", () => {
	// The WalletConnect provider and the policy throw from inside viem, which
	// wraps what it catches. Reading only the outermost error reported a refusal
	// as "An unknown RPC error occurred".
	it("is found under what viem put around it", async () => {
		const refusal = new FibxError(ErrorCode.POLICY_BLOCKED, "Over the cap.", {
			rule: "maxValue",
		});
		const wallet = createWalletClient({
			account: WALLET,
			chain: getChainConfig("base").viemChain,
			transport: custom({
				request: async ({ method }: { method: string }) => {
					if (method === "eth_chainId") return "0x2105";
					throw refusal;
				},
			}),
		});

		const error = await errorOf(wallet.sendTransaction({ to: FRIEND, value: 1n }));

		expect(error).not.toBe(refusal);
		expect(explainError(error)).toEqual({
			code: ErrorCode.POLICY_BLOCKED,
			message: "Over the cap.",
			details: { rule: "maxValue" },
		});
	});
});

describe("anything else", () => {
	it("is unknown, with its first line and nothing a terminal would act on", () => {
		const error = new Error(
			"\x1b[2Jboom at https://api.example/v1/users\n    at stack (x.js:1)"
		);

		expect(explainError(error)).toEqual({
			code: ErrorCode.UNKNOWN_ERROR,
			message: "[2Jboom at https://api.example/…",
		});
	});

	it.each([undefined, null, "", new Error("")])("is unknown without a text: %s", (thrown) => {
		const { code, message } = explainError(thrown);

		expect(code).toBe(ErrorCode.UNKNOWN_ERROR);
		expect(message).not.toBe("");
	});

	it("ends when its causes go round in a circle", () => {
		const first = new Error("first");
		first.cause = new Error("second", { cause: first });

		expect(explainError(first)).toMatchObject({ message: "first" });
	});
});
