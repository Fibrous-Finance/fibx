import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	numberToHex,
	parseEther,
	type Address,
	type Hex,
	type TransactionSerializedEIP1559,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { paths } from "../../lib/config.js";
import { ErrorCode } from "../../lib/errors.js";
import { FakeNetwork, RpcFailure } from "../../testing/network.js";
import {
	FRIEND,
	importFreshKey,
	importTestKey,
	resetMachine,
	WALLET,
	WALLET_KEY,
} from "../../testing/wallet.js";
import { readActivity } from "../activity/log.js";
import { requireSession, type Session } from "../auth/session.js";
import { savePolicy } from "../policy/store.js";
import { CHAIN_NAMES, getChainConfig } from "./constants.js";
import { createSigner } from "./signer.js";

let network: FakeNetwork;
let wallet: Address;

beforeEach(() => {
	resetMachine();
	wallet = importFreshKey();
	network = new FakeNetwork().install();
});

const signer = (chain = "base") => createSigner(requireSession(), getChainConfig(chain));
const send = async (value = 1n, chain = "base") =>
	(await signer(chain)).send({ to: FRIEND, value });

/** The same wallet in a second FibX: it shares the files, and nothing in memory. */
async function inAnotherProcess() {
	vi.resetModules();
	const other = await import("./signer.js");
	const { send: submit } = await other.createSigner(requireSession(), getChainConfig("base"));
	return (value: bigint) => submit({ to: FRIEND, value });
}

describe("what gets signed", () => {
	it("is the transaction that was asked for, from the session's wallet", async () => {
		const hash = await send(parseEther("0.1"));

		expect(network.sent).toEqual([
			expect.objectContaining({
				hash,
				chainId: 8453,
				from: wallet,
				to: FRIEND.toLowerCase(),
				value: parseEther("0.1"),
				nonce: 0,
			}),
		]);
	});

	/**
	 * viem asks the endpoint to fill in a whole transaction, and through 2.47
	 * signed whatever chain id came back: an approval for Monad was signed for
	 * Base. The chain id is ours, whatever the endpoint claims.
	 */
	it("carries our chain id when the endpoint claims another", async () => {
		network
			.on("eth_chainId", () => "0x1")
			.on("eth_fillTransaction", () => ({ raw: "0x", tx: { chainId: "0x1" } }));

		await send(1n, "monad");

		expect(network.sent[0]!.chainId).toBe(143);
		expect(network.requests).not.toContain("rpc eth_fillTransaction");
	});

	it("never exceeds the fee ceiling, however much gas the endpoint says it costs", async () => {
		network.gasPrice = 10n ** 15n;

		await expect(send()).rejects.toMatchObject({
			code: ErrorCode.POLICY_BLOCKED,
			details: { rule: "maxFee" },
		});
		expect(network.sent).toEqual([]);
	});

	/**
	 * There are pools that turn down a high tip. Tried without one, a swap passed
	 * and then reverted on the chain, which costs the whole fee.
	 */
	it("was tried at the tip it would be signed with", async () => {
		network.on("eth_estimateGas", ([tx], _chain, next) => {
			const { maxPriorityFeePerGas = "0x0" } = tx as { maxPriorityFeePerGas?: Hex };
			if (BigInt(maxPriorityFeePerGas) === network.gasPrice) {
				throw new RpcFailure(3, "execution reverted: tip too high");
			}
			return next();
		});
		const tipTooHigh = {
			code: ErrorCode.SIMULATION_FAILED,
			message: expect.stringContaining("tip too high"),
		};

		await expect((await signer()).estimateGas({ to: FRIEND })).rejects.toMatchObject(
			tipTooHigh
		);
		await expect(send()).rejects.toMatchObject(tipTooHigh);
		expect(network.sent).toEqual([]);
		expect(readActivity()).toEqual([]);
	});

	it("is nothing at all when the transaction would revert", async () => {
		network.on("eth_estimateGas", () => {
			throw new RpcFailure(3, "execution reverted: ERC20: transfer amount exceeds balance");
		});

		await expect(send()).rejects.toMatchObject({ code: ErrorCode.INSUFFICIENT_FUNDS });
		expect(network.sent).toEqual([]);
		expect(readActivity()).toEqual([]);
	});
});

describe("the gas limit", () => {
	/** Signs a transaction that takes this much now, and returns its limit. */
	async function limitFor(needed: bigint, chain: string): Promise<bigint> {
		network.on("eth_estimateGas", () => numberToHex(needed));
		await send(1n, chain);
		return network.sent[0]!.gas;
	}

	// What a swap takes changes with every block.
	it.each(CHAIN_NAMES)("leaves room on %s", async (chain) => {
		await expect(limitFor(1_000_000n, chain)).resolves.toBeGreaterThan(1_000_000n);
	});

	it("leaves little on Monad, which charges for all of it", async () => {
		await expect(limitFor(1_000_000n, "monad")).resolves.toBeLessThan(1_100_000n);
	});

	it("does not outgrow a HyperEVM block that the transaction fits in", async () => {
		await expect(limitFor(2_800_000n, "hyperevm")).resolves.toBe(3_000_000n);
	});

	// An account can have its transactions wait for a big block.
	it("leaves room where the transaction is over a small block itself", async () => {
		await expect(limitFor(3_200_000n, "hyperevm")).resolves.toBeGreaterThan(3_200_000n);
	});
});

describe("several transactions at once", () => {
	// Models call tools in parallel. Two sends that read the pending count
	// together signed the same nonce, and one of them was silently dropped
	// after its hash had been reported.
	it("get a nonce each", async () => {
		await Promise.all([send(1n), send(2n), send(3n)]);

		expect(network.sent.map((tx) => tx.nonce)).toEqual([0, 1, 2]);
		expect(network.sent.map((tx) => tx.value)).toEqual([1n, 2n, 3n]);
	});

	it("do not reuse a nonce that a lagging node still offers", async () => {
		network.on("eth_getTransactionCount", () => "0x0");

		await send(1n);
		await send(2n);

		expect(network.sent.map((tx) => tx.nonce)).toEqual([0, 1]);
	});

	// The CLI beside a running MCP server, with the same wallet.
	it("get a nonce each across processes too", async () => {
		const elsewhere = await inAnotherProcess();

		await Promise.all([send(1n), elsewhere(2n), send(3n)]);

		expect(network.sent.map((tx) => tx.nonce)).toEqual([0, 1, 2]);
	});

	// On Monad no node does: what is in no block yet, it shows to nobody.
	it("know what another process has just sent, though the node does not yet", async () => {
		network.on("eth_getTransactionCount", () => "0x0");
		network.on("eth_getTransactionByHash", () => null);
		network.on("eth_getTransactionReceipt", () => null);
		const elsewhere = await inAnotherProcess();

		await elsewhere(1n);
		await send(2n);

		expect(network.sent.map((tx) => tx.nonce)).toEqual([0, 1]);
	});

	// Skipping the nonce of one that never went out would leave the rest waiting for it.
	it("take over the nonce of one that a node refused", async () => {
		network.on("eth_sendRawTransaction", () => {
			throw new RpcFailure(-32000, "insufficient funds for gas * price + value");
		});
		await expect(send(1n)).rejects.toThrow();

		network.on("eth_sendRawTransaction", (_params, _chain, next) => next());
		await send(2n);

		expect(network.sent.map((tx) => tx.nonce)).toEqual([0]);
	});

	it("go on after one of them failed", async () => {
		savePolicy({ maxValue: { base: "0.5" } });

		const [refused, sent] = await Promise.allSettled([send(parseEther("1")), send(1n)]);

		expect(refused.status).toBe("rejected");
		expect(sent.status).toBe("fulfilled");
	});
});

describe("a broadcast whose reply is lost", () => {
	const loseReply = (accepted: boolean) =>
		network.on("eth_sendRawTransaction", async ([raw], chain) => {
			if (accepted) await network.accept(chain, raw as TransactionSerializedEIP1559);
			throw new RpcFailure(-32603, "upstream timed out");
		});

	it("is a success when the network turns out to know the transaction", async () => {
		loseReply(true);

		const hash = await send();

		expect(network.sent).toEqual([expect.objectContaining({ hash })]);
	});

	// "Failed" would be read as "send it again", which pays twice.
	it("is unconfirmed, with the hash, when nobody can tell", async () => {
		loseReply(false);

		await expect(send()).rejects.toMatchObject({
			code: ErrorCode.TX_UNCONFIRMED,
			details: { txHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) },
		});
	}, 15_000);

	/**
	 * A gateway reports its own trouble under the codes that nodes use. This was
	 * "the RPC refused the request", which means "not sent", and the repeat paid
	 * again.
	 */
	it.each([
		[-32000, "Unable to complete request at this time."],
		[-32000, "unknown transaction type"],
		[12, "Can't route your request to suitable provider"],
		[-32602, "Invalid params"],
	])(
		"is unconfirmed when all it hears is %d %s",
		async (code, message) => {
			network.on("eth_sendRawTransaction", async ([raw], chain) => {
				await network.accept(chain, raw as TransactionSerializedEIP1559).catch(() => {});
				throw new RpcFailure(code, message);
			});
			network.on("eth_getTransactionByHash", () => null);
			network.on("eth_getTransactionReceipt", () => null);

			await expect(send()).rejects.toMatchObject({
				code: ErrorCode.TX_UNCONFIRMED,
				details: { txHash: network.sent[0]?.hash ?? expect.any(String) },
			});
			expect(network.sent).toHaveLength(1);
		},
		15_000
	);

	it("goes to another endpoint when the first one returns no hash", async () => {
		let first: string | undefined;
		network.on("eth_sendRawTransaction", (_params, _chain, next, host) => {
			first ??= host;
			return host === first ? null : next();
		});

		const hash = await send();

		expect(network.sent).toEqual([expect.objectContaining({ hash })]);
	});

	/**
	 * One endpoint takes the transaction and loses the reply, and the next one is
	 * asked. What it says then is about a transaction that is out. This was
	 * reported as "another transaction went first, retry", without a hash.
	 */
	describe("by the first endpoint", () => {
		const thenSays = (message: string) => {
			let first: string | undefined;
			network.on("eth_sendRawTransaction", async ([raw], chain, _next, host) => {
				first ??= host;
				if (host !== first) throw new RpcFailure(-32000, message);
				await network.accept(chain, raw as TransactionSerializedEIP1559);
				throw new RpcFailure(-32603, "bad gateway");
			});
			// Base keeps what is in no block yet to itself.
			network.on("eth_getTransactionByHash", () => null);
			network.on("eth_getTransactionReceipt", () => null);
		};

		it("is a success when the second one has it already", async () => {
			thenSays("already known");

			const hash = await send();

			expect(network.sent).toEqual([expect.objectContaining({ hash })]);
		});

		it.each(["nonce too low", "replacement transaction underpriced"])(
			"is unconfirmed when the second one says: %s",
			async (message) => {
				thenSays(message);

				await expect(send()).rejects.toMatchObject({
					code: ErrorCode.TX_UNCONFIRMED,
					details: { txHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) },
				});
			},
			15_000
		);
	});

	// On another chain the answer to "did it go through?" is "never sent".
	it("names the chain in the command that looks it up", async () => {
		loseReply(false);

		await expect(send(1n, "monad")).rejects.toMatchObject({
			message: expect.stringMatching(/`fibx tx-status 0x[0-9a-f]{64} --chain monad`/),
			details: { chain: "monad" },
		});
	}, 15_000);

	it("is a failure when a node read it and refused", async () => {
		network.on("eth_sendRawTransaction", () => {
			throw new RpcFailure(-32000, "insufficient funds for gas * price + value");
		});

		await expect(send(parseEther("0.1"))).rejects.toMatchObject({
			code: ErrorCode.INSUFFICIENT_FUNDS,
			// The endpoint has the signed bytes: whoever doubts it can look.
			details: { txHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) },
		});
	});

	// The refusal is one endpoint's word, and it holds the signed bytes: it can say
	// no and send them on. Given back, 3 ETH went out under a limit of 1.
	it("still counts towards a 24-hour limit when a node refused it", async () => {
		savePolicy({ dailyValue: { base: "1" } });
		network.on("eth_sendRawTransaction", async ([raw], chain) => {
			await network.accept(chain, raw as TransactionSerializedEIP1559);
			throw new RpcFailure(-32000, "insufficient funds for gas * price + value");
		});

		await expect(send(parseEther("1"))).rejects.toMatchObject({
			code: ErrorCode.INSUFFICIENT_FUNDS,
		});

		await expect(send(1n)).rejects.toMatchObject({
			code: ErrorCode.POLICY_BLOCKED,
			details: { rule: "dailyValue" },
		});
	});

	// Both have the same nonce, so one of them is all that can ever land.
	it("counts once when it was refused and is signed again", async () => {
		savePolicy({ dailyValue: { base: "1" } });
		network.on("eth_sendRawTransaction", () => {
			throw new RpcFailure(-32000, "max fee per gas less than block base fee");
		});
		await expect(send(parseEther("0.8"))).rejects.toThrow();
		network.on("eth_sendRawTransaction", (_params, _chain, next) => next());

		await send(parseEther("0.8"));

		await expect(send(parseEther("0.8"))).rejects.toMatchObject({
			code: ErrorCode.POLICY_BLOCKED,
		});
		await send(parseEther("0.2"));
	});
});

describe("a caller that went away", () => {
	it("gets nothing signed", async () => {
		const { send: submit } = await signer();

		await expect(
			submit({ to: FRIEND, value: 1n }, { signal: AbortSignal.abort() })
		).rejects.toMatchObject({ code: ErrorCode.CANCELLED });
		expect(network.sent).toEqual([]);
	});

	it("gets nothing signed when it leaves during the preparation", async () => {
		const caller = new AbortController();
		network.on("eth_estimateGas", (_params, _chain, next) => {
			caller.abort();
			return next();
		});
		const { send: submit } = await signer();

		await expect(
			submit({ to: FRIEND, value: 1n }, { signal: caller.signal })
		).rejects.toMatchObject({ code: ErrorCode.CANCELLED });
		expect(network.sent).toEqual([]);
	});
});

describe("the record of what was signed", () => {
	it("has every transaction with its hash", async () => {
		const hash = await send(5n);

		expect(readActivity()).toEqual([
			expect.objectContaining({
				chain: "base",
				kind: "send",
				asset: "native",
				amount: "5",
				recipient: FRIEND,
				spends: true,
				hash,
			}),
		]);
	});
});

/**
 * getPrivateKey used to swallow a decryption failure, and this path then fell
 * through to the Privy branch: a user with an imported key and a damaged key
 * file was told to log in by email.
 */
describe("an imported key", () => {
	const keyFile = join(paths.config, "encryption-key");

	it("that cannot be decrypted says so, and names the key file", async () => {
		mkdirSync(paths.config, { recursive: true });
		writeFileSync(keyFile, "b".repeat(64));

		const attempt = signer();

		await expect(attempt).rejects.toMatchObject({ code: ErrorCode.DECRYPTION_FAILED });
		await expect(attempt).rejects.toThrow(keyFile);
	});

	it("leaves a damaged key file as it found it", async () => {
		writeFileSync(keyFile, "not a key");

		await expect(signer()).rejects.toMatchObject({ code: ErrorCode.DECRYPTION_FAILED });
		expect(readFileSync(keyFile, "utf-8")).toBe("not a key");
	});

	// Swap output goes to the session's address, so a file edited to name
	// another one would have this key pay for someone else's swap.
	it("that belongs to another address than the session names is refused", async () => {
		importTestKey({ walletAddress: FRIEND });

		await expect(signer()).rejects.toMatchObject({ code: ErrorCode.WALLET_ERROR });
	});
});

describe("a Privy wallet", () => {
	const session: Session = {
		walletAddress: WALLET,
		createdAt: "2026-12-01T00:00:00.000Z",
		type: "privy",
		walletId: "wallet-1",
		userJwt: "header.e30.signature",
	};

	const key = privateKeyToAccount(WALLET_KEY);
	type Fields = Record<string, string>;
	const asAsked = (tx: Fields) => ({
		chainId: Number(tx.chain_id),
		to: tx.to as Address,
		value: BigInt(tx.value!),
		nonce: Number(tx.nonce),
		gas: BigInt(tx.gas_limit!),
		maxFeePerGas: BigInt(tx.max_fee_per_gas!),
		maxPriorityFeePerGas: BigInt(tx.max_priority_fee_per_gas!),
	});

	/** fibx-server, which holds the test key. */
	function serve(
		sign = (tx: Fields) => key.signTransaction({ type: "eip1559", ...asAsked(tx) })
	) {
		const chainFetch = globalThis.fetch;
		vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input);
			if (!url.endsWith("/sign/transaction")) return chainFetch(input, init);
			const { transaction } = JSON.parse(init!.body as string) as { transaction: Fields };
			const signedTransaction = await sign(transaction);
			return Response.json({ signedTransaction });
		});
	}

	it("signs on the server and sends from here", async () => {
		serve();
		const { send: submit } = await createSigner(session, getChainConfig("base"));

		await submit({ to: FRIEND, value: 7n });

		expect(network.sent).toEqual([expect.objectContaining({ from: WALLET, value: 7n })]);
	});

	// The policy approved the request; only checking what came back makes it
	// approve the signature.
	it.each([
		["another recipient", { to: WALLET }],
		["another amount", { value: "0xffff" }],
		["another chain", { chain_id: "0x8f" }],
	])("does not send a signature for %s", async (_what, change) => {
		serve((tx) => key.signTransaction({ type: "eip1559", ...asAsked({ ...tx, ...change }) }));
		const { send: submit } = await createSigner(session, getChainConfig("base"));

		await expect(submit({ to: FRIEND, value: 7n })).rejects.toMatchObject({
			code: ErrorCode.PRIVY_ERROR,
		});
		expect(network.sent).toEqual([]);
	});

	// EIP-7702: it hands the account to a contract, and every field that used to
	// be compared was right.
	it("does not send one that came back with an authorization in it", async () => {
		serve(async (tx) => {
			const grant = await key.signAuthorization({ address: FRIEND, chainId: 8453, nonce: 1 });
			return key.signTransaction({
				type: "eip7702",
				authorizationList: [grant],
				...asAsked(tx),
			});
		});
		const { send: submit } = await createSigner(session, getChainConfig("base"));

		await expect(submit({ to: FRIEND, value: 7n })).rejects.toMatchObject({
			code: ErrorCode.PRIVY_ERROR,
		});
	});
});
