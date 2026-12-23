import {
	createPublicClient,
	createTransport,
	http,
	type EIP1193RequestFn,
	type PublicClient,
	type Transport,
} from "viem";
import { setTimeout as sleep } from "node:timers/promises";
import type { ChainConfig } from "./constants.js";
import { causes } from "../../lib/errors.js";

const TIMEOUT_MS = 8_000;
const ROUND_DELAY_MS = 400;

const METHOD_NOT_FOUND = -32601;

/**
 * The JSON-RPC codes under which a node speaks about the request: a revert,
 * parameters that are wrong, and three for a transaction it turns down. Asking
 * elsewhere would only replace that answer with a second one.
 *
 * Any other code is the endpoint's own, whatever number it gives it: "too many
 * requests" has four, dRPC says 12 when it has no node to ask, and Tatum -16401
 * for a method it wants to be paid for. Another endpoint may well answer.
 */
const NODE_CODES = [3, -32602, -32003, -32010, -32015];
/** The same, of a call in an eth_simulateV1. */
const isSimulationCode = (code: number) => code <= -38_000 && code > -39_000;

/**
 * Under these two both speak: geth says "nonce too low" with -32000, and a
 * gateway that its node did not answer in time. Only the words tell them apart.
 */
const SHARED_CODES = [-32000, -32603];

/** How a node says that it will not take a transaction. */
const REFUSED =
	/nonce (?:is )?too (?:low|high)|nonce has max|insufficient (?:funds|balance)|outoffunds|underpriced|higher priority|fee too low|fee cap|less than block base fee|gas limit|intrinsic gas|gas too low|invalid (?:sender|chain id|signature)|type not (?:supported|valid)|configured cap/i;

/** How a node says that a transaction would fail. */
const REVERTED =
	/revert|out of gas|gas required exceeds|exceeds (?:balance|allowance)|invalid opcode|stack (?:over|under)flow/i;

/** How geth, Nethermind, Besu and reth say that they have this very transaction already. */
const ALREADY_KNOWN = /already ?known|already imported|\bknown transaction/i;

/** An endpoint that throttles, shuts out, or is broken, by its HTTP status. */
const isEndpointStatus = (status: number) => [401, 403, 408, 429].includes(status) || status >= 500;

/** Turned away at the door. After any other failure the request may have been read, and acted on. */
const UNREAD_STATUS = [401, 403, 429];
const UNREAD_CODES = [METHOD_NOT_FOUND, -32005, -32007, -32016, 429];

const says = (error: unknown, words: RegExp) =>
	causes(error).some((e) => words.test(String(Reflect.get(Object(e), "details"))));

export const saysAlreadyKnown = (error: unknown): boolean => says(error, ALREADY_KNOWN);

/**
 * True when a node read a transaction and will not have it. By its words, since a
 * gateway can report anything under any code: what is less clear than this is not
 * a no, and the transaction may be out.
 */
export function refusesTransaction(error: unknown): boolean {
	return !isEndpointStatus(numberIn(error, "status") ?? 0) && says(error, REFUSED);
}

/** The first number under `key` in the error's chain. */
function numberIn(error: unknown, key: "code" | "status"): number | undefined {
	for (const cause of causes(error)) {
		const value: unknown = Reflect.get(Object(cause), key);
		if (typeof value === "number") return value;
	}
	return undefined;
}

/** True when a node read the request and said no; false when it is unclear anyone read it. */
export function isNodeAnswer(error: unknown): boolean {
	const status = numberIn(error, "status");
	if (status !== undefined && isEndpointStatus(status)) return false;
	const code = numberIn(error, "code");
	if (code === undefined) return false;
	if (SHARED_CODES.includes(code)) return says(error, REVERTED) || says(error, REFUSED);
	return NODE_CODES.includes(code) || isSimulationCode(code);
}

function wasRead(error: unknown): boolean {
	return !(
		UNREAD_STATUS.includes(numberIn(error, "status") ?? 0) ||
		UNREAD_CODES.includes(numberIn(error, "code") ?? 0)
	);
}

/**
 * Tries each endpoint in turn and stays with the one that last answered.
 *
 * viem's own `fallback` starts from the first endpoint on every request, so a
 * dead primary costs its full timeout on each of a swap's dozen calls; its
 * ranking avoids that by polling, which would keep the CLI's process alive.
 */
function firstToAnswer(urls: readonly string[]): Transport {
	let preferred = 0;
	return (parameters) => {
		const endpoints = urls.map((url) =>
			http(url, { timeout: TIMEOUT_MS, retryCount: 0 })(parameters)
		);
		const request = async ({ method, params }: { method: string; params?: unknown }) => {
			const isBroadcast = method === "eth_sendRawTransaction";
			const first = preferred;
			let unsupported = false;
			let failure: unknown;
			/** The failure of an endpoint that may have taken the request in all the same. */
			let unclear: unknown;
			// Someone's own endpoint has nobody to fall back on, so it gets one more try.
			const rounds = endpoints.length === 1 ? 3 : 2;
			for (let attempt = 0; attempt < endpoints.length * rounds; attempt++) {
				const index = (first + attempt) % endpoints.length;
				if (attempt > 0 && index === first) await sleep(ROUND_DELAY_MS);
				try {
					const answer: unknown = await endpoints[index]!.request({ method, params });
					// Its hash is what says that the transaction was taken.
					if (isBroadcast && !answer) throw new Error("The endpoint returned no hash.");
					// One method an endpoint lacks is no reason to leave it.
					if (!unsupported) preferred = index;
					return answer;
				} catch (error) {
					if (!isBroadcast) {
						if (isNodeAnswer(error)) throw error;
					} else if (saysAlreadyKnown(error)) {
						throw error;
					} else if (refusesTransaction(error)) {
						// "Nonce too low" from the second endpoint is what a transaction that
						// the first one passed on sounds like, so it settles nothing.
						throw unclear ?? error;
					}
					unsupported ||= numberIn(error, "code") === METHOD_NOT_FOUND;
					unclear ??= wasRead(error) ? error : undefined;
					failure = error;
				}
			}
			throw failure;
		};
		return createTransport({
			key: "firstToAnswer",
			name: "First endpoint to answer",
			type: "fallback",
			retryCount: 0,
			request: request as EIP1193RequestFn,
		});
	};
}

/**
 * A client for each endpoint, for a question where one node's "I do not know it"
 * is not the answer.
 */
export function endpointClients(chain: ChainConfig): PublicClient[] {
	return chain.rpcUrls.map((url) =>
		createPublicClient({
			chain: chain.viemChain,
			transport: http(url, { timeout: TIMEOUT_MS, retryCount: 0 }),
		})
	);
}

const clients = new Map<string, PublicClient>();

/** One read client per chain and endpoint list, so what viem and the transport learn is kept. */
export function getPublicClient(chain: ChainConfig): PublicClient {
	const key = [chain.id, ...chain.rpcUrls].join(" ");
	let client = clients.get(key);
	if (!client) {
		client = createPublicClient({
			chain: chain.viemChain,
			transport: firstToAnswer(chain.rpcUrls),
		});
		clients.set(key, client);
	}
	return client;
}
