import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanUp } from "../../lib/cleanup.js";
import { ErrorCode } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import { FakeNetwork, RpcFailure } from "../../testing/network.js";
import { FakeRelay, WALLET_HASH, type RelayOptions } from "../../testing/relay.js";
import { FRIEND, importTestKey, resetMachine, WALLET } from "../../testing/wallet.js";
import { requireSession, saveSession } from "../auth/session.js";
import { getChainConfig } from "../chain/constants.js";
import { encodeTransfer } from "../chain/erc20.js";
import { createSigner, type TxRequest } from "../chain/signer.js";
import { savePolicy } from "../policy/store.js";
import { createPairing } from "./connect.js";

/**
 * The seam between viem and the provider, which neither side's own tests cover:
 * viem asks its transport for things a WalletConnect session does not carry,
 * and sign-client refuses those before they reach the relay. So only the relay
 * is replaced here, by one that runs sign-client's own validators against what
 * FibX proposed when it paired. A method viem starts to use, or one missing
 * from the proposal, fails here.
 */
vi.mock("@walletconnect/sign-client", () => ({
	default: { init: (options: RelayOptions) => relay.init(options) },
}));

let relay: FakeRelay;
let network: FakeNetwork;

beforeEach(async () => {
	await cleanUp();
	resetMachine();
	relay = new FakeRelay();
	network = new FakeNetwork().install();

	const { topic, address } = await (await createPairing()).approval();
	saveSession({
		walletAddress: address,
		createdAt: "2026-12-01T00:00:00.000Z",
		type: "walletconnect",
		wcTopic: topic,
	});
	// Paired in one run, used in the next.
	await cleanUp();
});

const NATIVE: TxRequest = { to: FRIEND, value: 5n };

async function send(tx: TxRequest = NATIVE, chain = "base", signal?: AbortSignal) {
	const signer = await createSigner(requireSession(), getChainConfig(chain));
	return signer.send(tx, { signal });
}

/** What a caller is told, through whatever viem wrapped around it. */
const refusal = async (attempt: Promise<unknown>) =>
	attempt.then(
		() => null,
		(error: unknown) => explainError(error)
	);

describe("a transaction signed in the user's own wallet", () => {
	it("reaches the phone, and comes back as the hash the wallet gave it", async () => {
		await expect(send()).resolves.toBe(WALLET_HASH);

		expect(relay.asked).toEqual([
			{
				topic: requireSession().wcTopic,
				chainId: "eip155:8453",
				request: {
					method: "eth_sendTransaction",
					// All of it: what the policy did not see must not get this far.
					// The gas is advice, and the wallet's to change.
					params: [{ from: WALLET, to: FRIEND, value: "0x5", gas: expect.any(String) }],
				},
			},
		]);
		// The wallet broadcasts. FibX has nothing to.
		expect(network.sent).toEqual([]);
	});

	it("carries a contract call whole", async () => {
		const { address } = network.token("base", "USDC");
		const data = encodeTransfer(FRIEND, 1_000_000n);

		await send({ to: address, data });

		expect(relay.asked[0]!.request.params).toEqual([
			expect.objectContaining({ to: address, data }),
		]);
	});

	// A node that is told a price wants to see the wallet cover it, and a wallet
	// whose fees somebody else pays holds no native coin at all.
	it("is tried without naming a fee, which is the wallet's to set", async () => {
		const tried: unknown[] = [];
		network.on("eth_estimateGas", ([tx], _chain, next) => {
			tried.push(tx);
			return next();
		});

		await send();

		expect(tried).toEqual([{ from: WALLET, to: FRIEND, value: "0x5" }]);
	});

	// A wallet that is told nothing estimates for itself, and may leave no room:
	// the swap then runs out of gas when a pool has moved.
	it("tells the wallet the gas limit that FibX would sign itself", async () => {
		await send();
		importTestKey();
		await send();

		const [{ gas } = {}] = relay.asked[0]!.request.params;
		expect(BigInt(gas!)).toBe(network.sent[0]!.gas);
	});

	// A session holds several chains, and the one the wallet has open need not be
	// the one this is for.
	it("names the chain it is for", async () => {
		await send(NATIVE, "monad");

		expect(relay.asked.map(({ chainId }) => chainId)).toEqual(["eip155:143"]);
	});
});

describe("a transaction that must not reach the phone", () => {
	it("is one the policy refuses", async () => {
		savePolicy({ maxValue: { base: "0" } });

		await expect(refusal(send())).resolves.toMatchObject({
			code: ErrorCode.POLICY_BLOCKED,
			details: { rule: "maxValue" },
		});
		expect(relay.asked).toEqual([]);
	});

	it("is one that would fail on chain", async () => {
		network.on("eth_estimateGas", () => {
			throw new RpcFailure(3, "execution reverted: ERC20: transfer amount exceeds balance");
		});

		await expect(refusal(send())).resolves.toMatchObject({
			code: ErrorCode.INSUFFICIENT_FUNDS,
		});
		expect(relay.asked).toEqual([]);
	});

	it("is one whose caller has gone", async () => {
		await expect(refusal(send(NATIVE, "base", AbortSignal.abort()))).resolves.toMatchObject({
			code: ErrorCode.CANCELLED,
		});
		expect(relay.asked).toEqual([]);
	});
});

describe("what the wallet answers", () => {
	// viem tries a second method when it takes an error for "no such method", and
	// a person who has said no once would be asked again.
	it("is asked for once, and a no gets through as one", async () => {
		relay.onRequest = () => Promise.reject({ code: 4200, message: "Unsupported method" });

		await expect(refusal(send())).resolves.toEqual({
			code: ErrorCode.WALLET_REJECTED,
			message: "Wallet rejected the request: Unsupported method",
		});
		expect(relay.asked).toHaveLength(1);
	});

	it("is not taken for a no when it never came", async () => {
		relay.onRequest = () => Promise.reject(new Error("Request expired. Please try again."));

		await expect(refusal(send())).resolves.toMatchObject({ code: ErrorCode.TX_UNCONFIRMED });
	});
});
