import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseEther, toHex, type Hex } from "viem";
import { cleanUp } from "../../lib/cleanup.js";
import { paths, WC_STORAGE_FILE } from "../../lib/config.js";
import { ErrorCode } from "../../lib/errors.js";
import { FakeRelay, WALLET_HASH, type RelayOptions } from "../../testing/relay.js";
import { FRIEND, resetMachine, WALLET } from "../../testing/wallet.js";
import { readActivity } from "../activity/log.js";
import { SUPPORTED_CHAINS, type ChainName } from "../chain/constants.js";
import { savePolicy } from "../policy/store.js";
import { createPairing } from "./connect.js";
import { createWalletConnectProvider } from "./provider.js";

vi.mock("@walletconnect/sign-client", () => ({
	default: { init: (options: RelayOptions) => relay.init(options) },
}));

let relay: FakeRelay;
let topic: string;

beforeEach(async () => {
	await cleanUp();
	resetMachine();
	relay = new FakeRelay();
	({ topic } = await (await createPairing()).approval());
});
afterEach(() => void vi.useRealTimers());

const request = (method: string, params: unknown[] = [], chain: ChainName = "base") =>
	createWalletConnectProvider(topic, SUPPORTED_CHAINS[chain]).request({ method, params });

const send = (value: Hex = "0x7", chain?: ChainName) =>
	request("eth_sendTransaction", [{ from: WALLET, to: FRIEND, value }], chain);

describe("a transaction", () => {
	it("goes to the phone as it is, for the chain it is meant for", async () => {
		await expect(send("0x7", "monad")).resolves.toBe(WALLET_HASH);

		expect(relay.asked).toEqual([
			{
				topic,
				chainId: "eip155:143",
				request: {
					method: "eth_sendTransaction",
					params: [{ from: WALLET, to: FRIEND, value: "0x7" }],
				},
			},
		]);
		expect(readActivity()).toMatchObject([
			{ chain: "monad", amount: "7", recipient: FRIEND, hash: WALLET_HASH },
		]);
	});

	/**
	 * A session only carries what the wallet approved when it was paired, and no
	 * request can add to it, so the user is told what does. sign-client refuses
	 * such a request itself, with an error that looks like a lost answer: FibX
	 * then said that the transaction might still go through.
	 */
	it.each([
		["the chain", () => (relay.onPairing = () => Promise.resolve(["base"]))],
		["transactions on it", () => (relay.grants = () => false)],
	])("is not put to a wallet that did not approve %s", async (_what, approveLess) => {
		approveLess();
		({ topic } = await (await createPairing()).approval());

		await expect(send("0x7", "monad")).rejects.toMatchObject({
			code: ErrorCode.UNSUPPORTED_CHAIN,
			message: expect.stringMatching(/monad.*fibx auth connect/),
		});
		expect(relay.asked).toEqual([]);
		expect(readActivity()).toEqual([]);
	});

	it("says to pair again when the wallet has ended the session", async () => {
		topic = "ended-in-the-wallet";

		await expect(send()).rejects.toMatchObject({ code: ErrorCode.SESSION_EXPIRED });
	});

	/**
	 * A session lasts a week, and an MCP server can run for longer. sign-client
	 * refuses an old one with an error like that of a wallet which never answered.
	 */
	it("says so too when the session has run out while the process ran", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 8 * 24 * 60 * 60 * 1_000 });

		await expect(send()).rejects.toMatchObject({ code: ErrorCode.SESSION_EXPIRED });
		expect(readActivity()).toEqual([]);
	});
});

/**
 * sign-client does not refuse a request it cannot deliver. It queues it, gives up
 * after a minute and does not know either, so FibX told people to look for a
 * transaction on a phone that had never been asked, and counted it.
 */
describe("a relay that is down", () => {
	it("means that the wallet was not asked, and the daily limit is still there", async () => {
		savePolicy({ dailyValue: { base: "1" } });
		const all = toHex(parseEther("1"));
		relay.reachable = false;

		await expect(send(all)).rejects.toMatchObject({
			code: ErrorCode.WALLET_ERROR,
			message: expect.stringContaining("nothing was asked of the wallet"),
		});
		expect(relay.asked).toEqual([]);
		expect(readActivity()).toEqual([]);

		relay.reachable = true;
		await expect(send(all)).resolves.toBe(WALLET_HASH);
	});

	it("is given up on when it does not answer at all", async () => {
		relay.onConnect = () => new Promise(() => {});
		vi.useFakeTimers();

		const attempt = expect(send()).rejects.toMatchObject({ code: ErrorCode.WALLET_ERROR });
		await vi.advanceTimersByTimeAsync(20_000);

		await attempt;
	});

	// Earlier versions wrote over each other's lists. A session could lose the
	// subscription that its answers come through, and every one was missed.
	it("is not what a session looks like that has lost its subscription", async () => {
		const file = join(paths.config, WC_STORAGE_FILE);
		const stored = JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
		await cleanUp();
		writeFileSync(file, JSON.stringify({ ...stored, "wc@2:core:0.3//subscription": [] }));

		await expect(send()).resolves.toBe(WALLET_HASH);
	});
});

describe("everything else viem might ask a wallet", () => {
	/**
	 * viem asks for the chain id before every transaction. It is not a method the
	 * session negotiates, so forwarding it failed locally and no transaction could
	 * ever complete. The answer is the chain asked for, not whichever one the
	 * wallet has open: viem refuses to send when the two differ.
	 */
	it("gets the chain id without the wallet being asked", async () => {
		await expect(request("eth_chainId")).resolves.toBe("0x2105");
		await expect(request("eth_chainId", [], "monad")).resolves.toBe("0x8f");
		expect(relay.asked).toEqual([]);
	});

	// A signature can move as much as a transaction (a permit), and none of these
	// would have passed the policy.
	it.each([
		"personal_sign",
		"eth_sign",
		"eth_signTypedData_v4",
		"eth_signTransaction",
		"wallet_sendTransaction",
		"wallet_sendCalls",
	])("is refused: %s", async (method) => {
		await expect(request(method, [{ to: FRIEND, value: "0x7" }])).rejects.toMatchObject({
			code: ErrorCode.WALLET_ERROR,
			message: expect.stringContaining(method),
		});
		expect(relay.asked).toEqual([]);
	});
});

describe("the policy", () => {
	// Not just that it said no: a refusal that still lights up the phone invites
	// the user to approve what they had ruled out.
	it("refuses before the wallet is asked or the relay connected to", async () => {
		savePolicy({ maxValue: { base: "0.1" } });
		await cleanUp();
		const connections = relay.started;

		await expect(send(toHex(parseEther("0.2")))).rejects.toMatchObject({
			code: ErrorCode.POLICY_BLOCKED,
		});
		expect(relay.asked).toEqual([]);
		expect(relay.started).toBe(connections);
	});

	// viem leaves `value` out of a contract call.
	it("reads a transaction without a value as one that carries none", async () => {
		savePolicy({ maxValue: { base: "0" } });

		await expect(request("eth_sendTransaction", [{ from: WALLET, to: FRIEND }])).resolves.toBe(
			WALLET_HASH
		);
	});
});

describe("a wallet that says no", () => {
	it.each([
		[{ code: 5000, message: "User rejected." }, "Wallet rejected the request: User rejected."],
		// Zerion's Cancel. The sentence must not trail a colon.
		[{ code: 5000, message: "" }, "Wallet rejected the request."],
		[{ code: 4001, message: "\x1b[2JNo" }, "Wallet rejected the request: [2JNo"],
	])("is quoted, minus what could drive a terminal: %o", async (answer, message) => {
		relay.onRequest = () => Promise.reject(answer);

		await expect(send()).rejects.toMatchObject({ code: ErrorCode.WALLET_REJECTED, message });
	});

	it.each([
		{ code: 4100, message: "The requested account has not been authorized." },
		{ code: 4200, message: "Unsupported method" },
		{ code: 4902, message: "The selected chain is not enabled." },
		{ code: 5101, message: "Unsupported methods." },
		// Not every wallet uses the codes that are there for it.
		{ code: -32603, message: "MetaMask Tx Signature: User denied transaction signature." },
		{ code: 0, message: "Cancelled by the user" },
	])("does so with any answer that rules a transaction out: %o", async (answer) => {
		relay.onRequest = () => Promise.reject(answer);

		await expect(send()).rejects.toMatchObject({ code: ErrorCode.WALLET_REJECTED });
	});
});

/**
 * A wallet signs and broadcasts in one go. When its node times out after that, or
 * the session ends while the prompt is open, it reports an error over a
 * transaction that is out. Taken for a no, the daily limit was given back, and
 * the "retry" that followed paid a second time.
 */
describe("a wallet that reports an error", () => {
	it.each([
		// sign-client's own, for whatever is open when a session ends.
		[{ code: 6000, message: "User disconnected." }, "User disconnected."],
		[{ code: -32603, message: "request timed out" }, "request timed out"],
		[{ code: -32000, message: "already known" }, "already known"],
		// A node turned it down, after the wallet had signed it.
		[{ code: -32003, message: "Transaction rejected" }, "Transaction rejected"],
		[
			{ code: -32000, message: "request canceled (Client.Timeout exceeded)" },
			"request canceled (Client.Timeout exceeded)",
		],
		// MetaMask's code for everything that goes wrong is the one for a no.
		[{ code: 5000, message: "Network request failed" }, "Network request failed"],
		[{ code: -32603, message: "" }, "-32603"],
	])("may have sent it, and is quoted: %o", async (answer, words) => {
		relay.onRequest = () => Promise.reject(answer);

		await expect(send()).rejects.toMatchObject({
			code: ErrorCode.TX_UNCONFIRMED,
			message: expect.stringMatching(/^The wallet reported ".*before trying again\.$/),
		});
		await expect(send()).rejects.toThrow(`"${words}"`);
	});
});

describe("a wallet nobody heard back from", () => {
	/**
	 * The prompt can stay on the phone for minutes and still be approved. "Wallet
	 * rejected the request" would be read as "ask again", and the user then pays
	 * twice. The first is what sign-client throws when it stops waiting: an Error
	 * that has a code of its own.
	 */
	it.each([
		["ran out of time", () => Promise.reject(Object.assign(new Error("Expired"), { code: 6 }))],
		["lost the connection", () => Promise.reject(new Error("socket hang up"))],
		["answered with nothing", () => null],
		["answered with something else", () => ({ hash: WALLET_HASH })],
		["answered with half a hash", () => WALLET_HASH.slice(0, 40)],
	])("may have sent it: %s", async (_what, onRequest) => {
		relay.onRequest = onRequest;

		await expect(send()).rejects.toMatchObject({
			code: ErrorCode.TX_UNCONFIRMED,
			message: expect.stringMatching(/before trying again\.$/),
		});
	});

	it.each([
		["did not answer", new Error("Expired")],
		["lost the session", { code: 6000, message: "User disconnected." }],
		["could not reach its node", { code: -32603, message: "request timed out" }],
	])("counts towards a daily limit when it %s, unlike a no", async (_what, answer) => {
		savePolicy({ dailyValue: { base: "1" } });
		const most = toHex(parseEther("0.6"));

		relay.onRequest = () => Promise.reject({ code: 5000, message: "User rejected." });
		await expect(send(most)).rejects.toMatchObject({ code: ErrorCode.WALLET_REJECTED });
		relay.onRequest = () => Promise.reject(answer);
		await expect(send(most)).rejects.toMatchObject({ code: ErrorCode.TX_UNCONFIRMED });
		relay.onRequest = () => WALLET_HASH;

		await expect(send(most)).rejects.toMatchObject({ code: ErrorCode.POLICY_BLOCKED });
		expect(relay.asked).toHaveLength(2);
	});
});
