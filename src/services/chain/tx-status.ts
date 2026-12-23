import {
	isHash,
	TransactionNotFoundError,
	TransactionReceiptNotFoundError,
	type Address,
	type Hash,
	type PublicClient,
} from "viem";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { readActivity } from "../activity/log.js";
import type { ChainConfig } from "./constants.js";
import { endpointClients, getPublicClient } from "./rpc.js";

export type TxStatus =
	| {
			status: "confirmed" | "reverted";
			blockNumber: string;
			gasUsed: string;
			from: Address;
			/** Null for a contract creation. */
			to: Address | null;
	  }
	| { status: "pending"; from?: string; to?: string | null }
	/**
	 * On no node that answered: never sent, dropped, sent on another chain, or
	 * sped up from the wallet, which gives it a new hash.
	 */
	| { status: "not_found" };

export function validateHash(hash: string): Hash {
	if (isHash(hash)) return hash;
	throw new FibxError(
		ErrorCode.VALIDATION_ERROR,
		"A transaction hash is 0x followed by 64 hexadecimal characters."
	);
}

/**
 * Where a transaction stands. A missing receipt is an answer, not a failure:
 * reported as one, it reads as "the swap failed" and gets sent again.
 *
 * So does "no such transaction", from a node that is behind or never had it. It
 * is only believed when nobody has anything better to say.
 */
export async function getTxStatus(chain: ChainConfig, hash: Hash): Promise<TxStatus> {
	const answer = await askOne(getPublicClient(chain), hash);
	if (answer.status !== "not_found") return answer;
	const elsewhere = chain.rpcUrls.length > 1 ? await askAll(chain, hash) : null;
	return elsewhere ?? justSigned(chain, hash) ?? answer;
}

/** What the first endpoint that knows a transaction says of it. Null when none does, or none answers. */
export async function askAll(chain: ChainConfig, hash: Hash): Promise<TxStatus | null> {
	const known = endpointClients(chain).map(async (client) => {
		const answer = await askOne(client, hash);
		if (answer.status === "not_found") throw new Error("not known here");
		return answer;
	});
	return Promise.any(known).catch(() => null);
}

/** A block takes a second or two. One that is not in any after this long was dropped. */
const UNSEEN_MS = 2 * 60_000;

/**
 * Pending, for one that was signed here a moment ago. Monad's nodes, and Base's
 * own, show nobody a transaction before it is in a block.
 */
function justSigned(chain: ChainConfig, hash: Hash): TxStatus | null {
	const since = Date.now() - UNSEEN_MS;
	try {
		const signed = readActivity().find(
			(entry) =>
				entry.hash === hash && entry.chain === chain.name && Date.parse(entry.at) > since
		);
		return signed ? { status: "pending", from: signed.from, to: signed.to } : null;
	} catch {
		// A damaged record has nothing to say about this.
		return null;
	}
}

async function askOne(client: PublicClient, hash: Hash): Promise<TxStatus> {
	try {
		const receipt = await client.getTransactionReceipt({ hash });
		return {
			status: receipt.status === "success" ? "confirmed" : "reverted",
			blockNumber: receipt.blockNumber.toString(),
			gasUsed: receipt.gasUsed.toString(),
			from: receipt.from,
			to: receipt.to,
		};
	} catch (error) {
		if (!(error instanceof TransactionReceiptNotFoundError)) throw error;
	}
	try {
		const { from, to } = await client.getTransaction({ hash });
		return { status: "pending", from, to };
	} catch (error) {
		if (!(error instanceof TransactionNotFoundError)) throw error;
		return { status: "not_found" };
	}
}
