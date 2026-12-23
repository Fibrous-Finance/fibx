import { isValidNamespacesRequest } from "@walletconnect/utils";
import { isHash, type Address, type Hash, type Hex } from "viem";
import type { ChainConfig } from "../chain/constants.js";
import { getSignClient, withTimeout } from "./client.js";
import { getActiveSession } from "./connect.js";
import { isDecline, isWalletAnswer, withReason } from "./errors.js";
import { caip2, SEND_TRANSACTION } from "./namespaces.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { plainText } from "../../lib/text.js";
import { signWithinPolicy } from "../policy/enforce.js";

export interface WalletConnectProvider {
	request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

/** The fields of an eth_sendTransaction viem fills in for a wallet. */
interface WalletTransaction {
	from?: Address;
	to?: Address;
	value?: Hex;
	data?: Hex;
	gas?: Hex;
}

/** As long as the SDK gives one attempt to connect. */
const CONNECT_WITHIN_MS = 15_000;

/**
 * An EIP-1193 shim viem's `custom()` transport can wrap. Every request is
 * pinned to one chain, because a WalletConnect session can hold several and the
 * wallet needs to be told which one this call belongs to.
 *
 * It answers two methods and refuses the rest: a signature request that did not
 * come through eth_sendTransaction would reach the phone without the policy
 * having seen it.
 */
export function createWalletConnectProvider(
	topic: string,
	chain: ChainConfig
): WalletConnectProvider {
	const chainId = caip2(chain.id);

	async function askWallet(tx: WalletTransaction): Promise<Hash> {
		const signClient = await getSignClient();
		let answer: unknown;
		try {
			answer = await signClient.request({
				topic,
				chainId,
				request: { method: SEND_TRANSACTION, params: [tx] },
			});
		} catch (error) {
			if (isDecline(error)) {
				throw new FibxError(
					ErrorCode.WALLET_REJECTED,
					withReason("Wallet rejected the request", error)
				);
			}
			// The request was delivered, so this is not "nothing happened". The
			// prompt can stay on the phone for minutes and still be approved, and
			// a wallet that reports an error may have signed before it.
			throw new FibxError(
				ErrorCode.TX_UNCONFIRMED,
				isWalletAnswer(error)
					? `The wallet reported "${plainText(error.message) || error.code}", but may have sent the transaction ` +
							"all the same. Check its activity before trying again."
					: "The wallet did not answer in time. If the request is still open there, approving it will send " +
							"the transaction — check the wallet before trying again.",
				undefined,
				{ cause: error }
			);
		}
		if (typeof answer === "string" && isHash(answer)) return answer;
		throw new FibxError(
			ErrorCode.TX_UNCONFIRMED,
			"The wallet approved the request but returned no transaction hash. Check the wallet's activity before trying again."
		);
	}

	/**
	 * A session carries only what the wallet approved when it was paired.
	 * signClient.request checks that too, before anything reaches the relay, but
	 * throws the same kind of error as for a wallet that never answered. Checked
	 * here, "it was never asked" does not turn into "it may have been sent".
	 *
	 * No request can add a chain to a session, so the user is told what does.
	 */
	async function assertApproved(): Promise<void> {
		const { namespaces } = await getActiveSession(topic);
		if (isValidNamespacesRequest(namespaces, chainId, SEND_TRANSACTION)) return;

		throw new FibxError(
			ErrorCode.UNSUPPORTED_CHAIN,
			`Your wallet did not approve transactions on ${chain.name} for this session. ` +
				`Make sure ${chain.name} is set up in the wallet, then run \`fibx auth connect\` to pair again.`
		);
	}

	/**
	 * A request made without a connection is not refused either: the SDK queues
	 * it, and gives up a minute later without knowing whether it was delivered.
	 * And without the subscription the wallet's answer has nowhere to go. So both
	 * come first, while "nothing was asked" is still true.
	 */
	async function assertConnected(): Promise<void> {
		const { relayer } = (await getSignClient()).core;
		const connect = async () => {
			if (!relayer.connected) await relayer.transportOpen();
			if (!(await relayer.subscriber.isSubscribed(topic))) await relayer.subscribe(topic);
		};
		try {
			await withTimeout(connect(), CONNECT_WITHIN_MS);
		} catch (error) {
			throw new FibxError(
				ErrorCode.WALLET_ERROR,
				"The WalletConnect relay cannot be reached, so nothing was asked of the wallet. " +
					"Check the internet connection and try again.",
				undefined,
				{ cause: error }
			);
		}
	}

	return {
		async request({ method, params = [] }) {
			// viem asks the transport for the chain id before every
			// eth_sendTransaction. The session negotiates that one method only, so
			// signClient.request() would reject eth_chainId locally against the
			// approved namespaces and no transaction could ever complete.
			//
			// The provider is pinned to one chain, so it answers without a relay
			// round-trip — and `chain` is also the only correct answer: a session
			// can hold several chains, viem compares this against the client's
			// chain and refuses to send on a mismatch, and the wallet's own
			// current chain need not be the one this request is CAIP-2 scoped to.
			if (method === "eth_chainId") return `0x${chain.id.toString(16)}`;

			if (method !== SEND_TRANSACTION) {
				throw new FibxError(
					ErrorCode.WALLET_ERROR,
					`${method} is not available over WalletConnect. FibX asks the wallet only for ${SEND_TRANSACTION}.`
				);
			}

			// The policy comes first, so a refusal neither waits for the relay nor
			// lights up the phone.
			const tx = (params[0] ?? {}) as WalletTransaction;
			return signWithinPolicy(
				{
					chain: chain.name,
					from: tx.from,
					to: tx.to,
					value: tx.value ? BigInt(tx.value) : 0n,
					data: tx.data,
				},
				{
					sign: async () => {
						await assertApproved();
						await assertConnected();
						return askWallet(tx);
					},
					hashOf: (hash) => hash,
					provesUnsigned: (error) =>
						!(error instanceof FibxError && error.code === ErrorCode.TX_UNCONFIRMED),
				}
			);
		},
	};
}
