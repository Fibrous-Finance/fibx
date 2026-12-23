import {
	BaseError,
	createWalletClient,
	custom,
	isAddressEqual,
	keccak256,
	type Address,
	type FeeValuesEIP1559,
	type Hash,
	type Hex,
	type PublicClient,
	type TransactionSerializableEIP1559,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { getNodeError } from "viem/utils";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { readActivity, type Activity } from "../activity/log.js";
import { getPrivateKey, type Session } from "../auth/session.js";
import { signWithinPolicy } from "../policy/enforce.js";
import { signWithPrivy } from "../privy/account.js";
import { paths } from "../../lib/config.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { takeLock } from "../../lib/files.js";
import { createQueue } from "../../lib/queue.js";
import { txStatusCommand, type ChainConfig } from "./constants.js";
import { simulationError } from "./revert.js";
import { getPublicClient, refusesTransaction, saysAlreadyKnown } from "./rpc.js";
import { askAll } from "./tx-status.js";

export interface TxRequest {
	to: Address;
	data?: Hex;
	value?: bigint;
}

export interface SendOptions {
	/** Checked before every signature: a caller that has gone away must not be paid for. */
	signal?: AbortSignal;
	/** "Approval", for one that comes before what was asked for, and is not it. */
	what?: string;
}

/**
 * The wallet behind the session, on one chain. The only way FibX sends a
 * transaction, whichever of the three signing paths it is on.
 */
export interface Signer {
	readonly address: Address;
	readonly chain: ChainConfig;
	readonly publicClient: PublicClient;
	/** Gas units, by running the transaction on the current block. Throws why it would revert. */
	estimateGas(tx: TxRequest): Promise<bigint>;
	/** The most this much gas could be signed to cost, in wei. Undefined where the wallet sets the fee. */
	feeLimit(gas: bigint): Promise<bigint | undefined>;
	/** Signs and broadcasts one transaction, after the policy has allowed it. */
	send(tx: TxRequest, options?: SendOptions): Promise<Hash>;
}

export async function createSigner(session: Session, chain: ChainConfig): Promise<Signer> {
	const publicClient = getPublicClient(chain);

	if (session.type === "walletconnect") {
		const address = session.walletAddress as Address;
		const submit = await walletConnectSender(session, address, chain);
		// Without a fee: the wallet sets it, and may have somebody else pay.
		const estimate = (tx: TxRequest) => estimateGas(publicClient, chain, address, tx);
		return {
			address,
			chain,
			publicClient,
			estimateGas: estimate,
			feeLimit: () => Promise.resolve(undefined),
			send: (tx, options) =>
				inTurn(accountKey(chain, address), async () => {
					assertWanted(options?.signal);
					// Before the phone lights up: nobody should approve a
					// transaction that is known to fail.
					const gas = withHeadroom(await estimate(tx), chain);
					assertWanted(options?.signal);
					return submit(tx, gas);
				}),
		};
	}

	const account = localAccount(session);
	const { address } = account;
	return {
		address,
		chain,
		publicClient,
		estimateGas: async (tx) =>
			estimateGas(publicClient, chain, address, tx, await estimateFees(publicClient, chain)),
		feeLimit: async (gas) => {
			const { maxFeePerGas } = await estimateFees(publicClient, chain);
			return withHeadroom(gas, chain) * maxFeePerGas;
		},
		send: (tx, options) =>
			inTurn(accountKey(chain, address), () =>
				aloneOn(chain, () => signAndBroadcast(publicClient, chain, account, tx, options))
			),
	};
}

/** The room alone must not make a transaction too big for a block that it fits in. */
function withHeadroom(gas: bigint, { gasMargin, blockGas }: ChainConfig): bigint {
	const limit = (gas * BigInt(100 + gasMargin)) / 100n;
	return blockGas && gas <= blockGas && limit > blockGas ? blockGas : limit;
}

const estimateFees = (client: PublicClient, { viemChain }: ChainConfig) =>
	client.estimateFeesPerGas({ type: "eip1559", chain: viemChain });

interface LocalAccount {
	address: Address;
	sign: (tx: TransactionSerializableEIP1559) => Promise<Hex>;
}

/** The two paths that hand FibX signed bytes to broadcast: an imported key, and Privy. */
function localAccount(session: Session): LocalAccount {
	// Branch on the session type, not on whether a key came back: a private-key
	// session whose key cannot be read must say so, not fall through to the
	// Privy branch and ask for an email login it never had.
	if (session.type === "private-key") {
		const key = getPrivateKey(session);
		if (!key) {
			throw new FibxError(
				ErrorCode.WALLET_ERROR,
				"This session has no private key. Run `fibx auth import` to import it again."
			);
		}
		const account = privateKeyToAccount(key as Hex);
		// Swap output and balances follow the session's address. If the file was
		// edited to name another one, the key would pay for someone else's swap.
		if (!isAddressEqual(account.address, session.walletAddress as Address)) {
			throw new FibxError(
				ErrorCode.WALLET_ERROR,
				`session.json names ${session.walletAddress}, but its key belongs to ${account.address}. Run \`fibx auth import\` again.`
			);
		}
		return { address: account.address, sign: (tx) => account.signTransaction(tx) };
	}

	const { userJwt, walletId } = session;
	if (!userJwt || !walletId) {
		throw new FibxError(
			ErrorCode.SESSION_EXPIRED,
			"This session is incomplete. Run `fibx auth login <email>` to sign in again."
		);
	}
	const address = session.walletAddress as Address;
	return { address, sign: (tx) => signWithPrivy(tx, { token: userJwt, walletId, address }) };
}

/**
 * With the fees the transaction will be signed at, where FibX sets them. There are
 * pools that turn down a high tip: asked without one they say yes, and the
 * transaction then reverts on the chain, at its full price.
 */
async function estimateGas(
	client: PublicClient,
	chain: ChainConfig,
	account: Address,
	tx: TxRequest,
	fees?: FeeValuesEIP1559
): Promise<bigint> {
	try {
		return await client.estimateGas({ account, ...tx, ...fees });
	} catch (error) {
		throw simulationError(error, chain);
	}
}

function assertWanted(signal: AbortSignal | undefined): void {
	if (!signal?.aborted) return;
	throw new FibxError(
		ErrorCode.CANCELLED,
		"Cancelled before this transaction was signed. Nothing more was sent."
	);
}

/**
 * Fields are filled here rather than by viem's prepareTransactionRequest, which
 * asks the RPC to fill the whole transaction (eth_fillTransaction). Through
 * viem 2.47 that let the RPC pick the chain id too, so an approval for one
 * chain could come back signed for another. The chain id here is ours.
 */
async function signAndBroadcast(
	client: PublicClient,
	chain: ChainConfig,
	account: LocalAccount,
	{ to, data, value = 0n }: TxRequest,
	{ signal, what }: SendOptions = {}
): Promise<Hash> {
	assertWanted(signal);
	const fees = await estimateFees(client, chain);
	const [estimated, nonce] = await Promise.all([
		estimateGas(client, chain, account.address, { to, data, value }, fees),
		nextNonce(client, chain, account.address),
	]);
	const tx = {
		type: "eip1559",
		chainId: chain.id,
		to,
		data,
		value,
		nonce,
		gas: withHeadroom(estimated, chain),
		maxFeePerGas: fees.maxFeePerGas,
		maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
	} as const satisfies TransactionSerializableEIP1559;

	assertWanted(signal);
	const raw = await signWithinPolicy(
		{
			chain: chain.name,
			from: account.address,
			to,
			value,
			data,
			maxFeeWei: tx.gas * tx.maxFeePerGas,
			nonce,
		},
		{
			sign: () => account.sign(tx),
			hashOf: keccak256,
			provesUnsigned: () => true,
			submit: (signed) => broadcast(client, chain, signed, what),
		}
	);
	lastSent.set(accountKey(chain, account.address), { nonce, at: Date.now() });
	return keccak256(raw);
}

/**
 * Hands signed bytes to the network. Returns once they are out, and throws
 * TX_UNCONFIRMED when nobody can tell.
 *
 * The hash exists before the broadcast. When the reply is lost — a gateway
 * timeout, a dropped connection — the transaction may be in the mempool, and an
 * error without the hash reads as "nothing happened, try again", which pays
 * twice.
 */
async function broadcast(
	client: PublicClient,
	chain: ChainConfig,
	raw: Hex,
	what: string | undefined
): Promise<void> {
	const hash = keccak256(raw);
	try {
		await client.sendRawTransaction({ serializedTransaction: raw });
	} catch (error) {
		if (saysAlreadyKnown(error)) return;
		// Only when no endpoint before it may have taken the transaction in: see firstToAnswer.
		if (error instanceof BaseError && refusesTransaction(error)) {
			const refusal = simulationError(getNodeError(error, {}), chain);
			throw new FibxError(
				refusal.code,
				refusal.message,
				{ ...refusal.details, txHash: hash },
				{ cause: error }
			);
		}
		if (await isOut(chain, hash)) return;
		throw new FibxError(
			ErrorCode.TX_UNCONFIRMED,
			`${what ? `${what} transaction` : "Transaction"} ${hash} was signed and sent, but the network did not confirm receiving it. ` +
				`It may still go through — check it with \`${txStatusCommand(chain, hash)}\` before sending it again.`,
			{ txHash: hash, chain: chain.name },
			{ cause: error }
		);
	}
}

/** Looks for two blocks: where the mempool is private, that is when others get to see it. */
async function isOut(chain: ChainConfig, hash: Hash): Promise<boolean> {
	for (const delay of [0, 1_500, 3_000]) {
		await sleep(delay);
		if (await askAll(chain, hash)) return true;
	}
	return false;
}

const accountKey = (chain: ChainConfig, address: Address) => `${chain.id}:${address.toLowerCase()}`;

const lastSent = new Map<string, { nonce: number; at: number }>();
/** How long a public RPC's nodes may disagree about what is pending. */
const NONCE_LAG_MS = 30_000;

/**
 * The next nonce, from the chain's pending count.
 *
 * Read fresh each time rather than counted locally, so a transaction sent from
 * elsewhere, or one that was dropped, does not leave this wallet stuck. The one
 * exception: a public RPC is many nodes, and right after a send one of them can
 * still answer with the nonce that was just used, here or by the FibX process
 * beside this one.
 */
async function nextNonce(
	client: PublicClient,
	chain: ChainConfig,
	address: Address
): Promise<number> {
	const pending = await client.getTransactionCount({ address, blockTag: "pending" });
	const since = Date.now() - NONCE_LAG_MS;
	const last = lastSent.get(accountKey(chain, address));
	const next = last && last.at > since ? Math.max(pending, last.nonce + 1) : pending;

	for (const { nonce, hash, sent } of signedSince(since, chain, address)) {
		if (nonce < next) break;
		// Signed is not sent: a node may have refused it, and skipping its nonce
		// would leave everything after it waiting. Where the record does not say, a
		// node may know; not on Monad, which shows nobody what is in no block yet.
		if (sent || (await askAll(chain, hash))) return nonce + 1;
	}
	return next;
}

/** What the record has for this wallet, whichever process signed it. Highest nonce first. */
function signedSince(since: number, chain: ChainConfig, address: Address) {
	let entries: Activity[];
	try {
		entries = readActivity();
	} catch {
		return [];
	}
	return entries
		.flatMap(({ at, chain: on, from, nonce, hash, sent }) =>
			nonce !== undefined &&
			hash &&
			on === chain.name &&
			from?.toLowerCase() === address.toLowerCase() &&
			Date.parse(at) > since
				? [{ nonce, hash: hash as Hash, sent }]
				: []
		)
		.sort((a, b) => b.nonce - a.nonce);
}

/** Two sends that read the pending count together would sign the same nonce, and one of them be dropped. */
const inTurn = createQueue();

/** Signing takes seconds, or half a minute when fibx-server or an endpoint is slow. */
const TURN_WAIT_MS = 60_000;

/** The same across processes: the CLI runs beside an MCP server, with the same wallet. */
async function aloneOn<T>(chain: ChainConfig, work: () => Promise<T>): Promise<T> {
	let release = () => {};
	try {
		release = await takeLock(join(paths.config, `sending-${chain.name}`), TURN_WAIT_MS);
	} catch (error) {
		if (error instanceof FibxError) throw error;
		// A config directory that cannot be written to must not stop signing.
	}
	try {
		return await work();
	} finally {
		release();
	}
}

async function walletConnectSender(session: Session, account: Address, chain: ChainConfig) {
	if (!session.wcTopic) {
		throw new FibxError(
			ErrorCode.WALLET_ERROR,
			"WalletConnect session has no pairing. Run `fibx auth connect`."
		);
	}

	// Imported here rather than at the top so the WalletConnect SDK stays out of
	// every other command's startup: this module is on the path of send, trade
	// and aave, and a static import made all of them pay for it.
	const { createWalletConnectProvider } = await import("../walletconnect/provider.js");

	// The account is a bare address, not a local account: that makes viem emit
	// eth_sendTransaction through the transport instead of signing locally.
	// MetaMask does not implement eth_signTransaction over WalletConnect.
	const wallet = createWalletClient({
		account,
		chain: chain.viemChain,
		transport: custom(createWalletConnectProvider(session.wcTopic, chain)),
	});
	// The gas goes along because not every wallet leaves room over its own
	// estimate. MetaMask leaves none on a network that the user has added.
	return (tx: TxRequest, gas: bigint) => wallet.sendTransaction({ ...tx, gas });
}
