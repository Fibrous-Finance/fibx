import type { IKeyValueStorage } from "@walletconnect/keyvaluestorage";
import type { SessionTypes } from "@walletconnect/types";
import {
	getInternalError,
	isValidNamespacesChainId,
	isValidNamespacesRequest,
} from "@walletconnect/utils";
import type { Hash } from "viem";
import { CHAIN_NAMES, SUPPORTED_CHAINS, type ChainName } from "../services/chain/constants.js";
import { WALLET } from "./wallet.js";

export interface WalletRequest {
	topic: string;
	chainId: string;
	request: { method: string; params: Record<string, string>[] };
}

type StoredSession = Pick<SessionTypes.Struct, "topic" | "namespaces" | "expiry">;
type Proposal = Record<string, { methods: string[]; events: string[] }>;

const SESSIONS = "wc@2:client:0.3//session";
const SUBSCRIPTIONS = "wc@2:core:0.3//subscription";

/** What the package gives a session by default. */
const SEVEN_DAYS = 7 * 24 * 60 * 60;

/** What the wallet answers a transaction with, unless a test has it do something else. */
export const WALLET_HASH: Hash = `0x${"c".repeat(64)}`;

/**
 * WalletConnect in memory: the relay, and the wallet at the other end of it.
 *
 * It takes the place of `@walletconnect/sign-client` and of nothing above it:
 *
 *     vi.mock("@walletconnect/sign-client", () => ({
 *         default: { init: (options: RelayOptions) => relay.init(options) },
 *     }));
 *
 * It keeps to what that package does where it matters. Sessions live in the
 * storage it is given, so they are there for the next process or they are not.
 * A request outside of what the wallet approved throws before it is sent, by
 * the package's own validators. The answer to one that is sent only arrives
 * where the topic is subscribed to. And a wallet's "no" arrives as the bare
 * `{ code, message }` from the wire, while everything else is an Error.
 */
export class FakeRelay {
	/** Every request that reached the phone. */
	readonly asked: WalletRequest[] = [];
	/** The pairings the wallet was told are over. */
	readonly ended: string[] = [];
	/** Clients started, which is one for each process that uses the relay. */
	started = 0;
	reachable = true;
	/** How long the relay takes to accept a connection. */
	onConnect: () => Promise<void> = () => Promise.resolve();

	/** What the person does with the QR code: which chains they approve, or a rejection. */
	onPairing: () => Promise<readonly ChainName[]> = () => Promise.resolve(CHAIN_NAMES);
	/** Which of the methods it is asked for the wallet allows. */
	grants: (method: string) => boolean = () => true;
	/** What the person does with a transaction. */
	onRequest: (request: WalletRequest) => unknown = () => WALLET_HASH;
	/** How long the relay takes over a goodbye. */
	onDisconnect: () => Promise<void> = () => Promise.resolve();

	#pairings = 0;

	async init({ storage }: RelayOptions) {
		this.started += 1;
		const stored = (await storage.getItem<StoredSession[]>(SESSIONS)) ?? [];
		const sessions = new Map(stored.map((session) => [session.topic, session]));
		const subscriptions = (await storage.getItem<{ topic: string }[]>(SUBSCRIPTIONS)) ?? [];
		const listening = new Set(subscriptions.map(({ topic }) => topic));
		const persist = async () => {
			await storage.setItem(SESSIONS, [...sessions.values()]);
			await storage.setItem(
				SUBSCRIPTIONS,
				[...listening].map((topic) => ({ topic }))
			);
		};

		const get = (topic: string) => {
			const session = sessions.get(topic);
			if (!session) throw new Error(`No matching key. session: ${topic}`);
			return session;
		};
		const relayer = {
			connected: false,
			transportOpen: async () => {
				await this.onConnect();
				if (!this.reachable) throw new Error("Couldn't establish socket connection");
				relayer.connected = true;
			},
			transportClose: () => Promise.resolve(),
			subscribe: async (topic: string) => {
				listening.add(topic);
				await persist();
			},
			subscriber: { isSubscribed: async (topic: string) => listening.has(topic) },
		};
		const assertReachable = () => {
			if (!this.reachable) throw new Error("Socket stalled when trying to connect");
		};

		return {
			core: { heartbeat: { stop: () => {} }, relayer },
			session: { get },

			connect: async ({ optionalNamespaces }: { optionalNamespaces: Proposal }) => {
				assertReachable();
				this.#pairings += 1;
				const topic = `topic-${this.#pairings}`;
				const { methods: wanted, events } = optionalNamespaces.eip155!;
				const approval = async () => {
					const chains = await this.onPairing();
					const accounts = chains.map(
						(name) => `eip155:${SUPPORTED_CHAINS[name].id}:${WALLET}`
					);
					const methods = wanted.filter(this.grants);
					const session = {
						topic,
						namespaces: { eip155: { accounts, methods, events } },
						expiry: Math.floor(Date.now() / 1_000) + SEVEN_DAYS,
					};
					sessions.set(topic, session);
					listening.add(topic);
					await persist();
					return session;
				};
				return { uri: `wc:${topic}@2?relay-protocol=irn&symKey=5ec2e7`, approval };
			},

			request: async (asked: WalletRequest) => {
				const { namespaces, expiry } = get(asked.topic);
				if (expiry * 1_000 <= Date.now()) {
					throw new Error(getInternalError("EXPIRED", asked.topic).message);
				}
				const { chainId, request } = asked;
				const problem = !isValidNamespacesChainId(namespaces, chainId)
					? `request() chainId: ${chainId}`
					: !isValidNamespacesRequest(namespaces, chainId, request.method)
						? `request() method: ${request.method}`
						: null;
				if (problem)
					throw new Error(getInternalError("MISSING_OR_INVALID", problem).message);
				assertReachable();
				this.asked.push(asked);
				const answer = await this.onRequest(asked);
				return listening.has(asked.topic) ? answer : new Promise(() => {});
			},

			disconnect: async ({ topic }: { topic: string }) => {
				assertReachable();
				get(topic);
				await this.onDisconnect();
				this.ended.push(topic);
				sessions.delete(topic);
				listening.delete(topic);
				await persist();
			},
		};
	}
}

export interface RelayOptions {
	storage: IKeyValueStorage;
}
