import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import SignClient from "@walletconnect/sign-client";
import type { ISignClient, SessionTypes } from "@walletconnect/types";
import { getSdkError } from "@walletconnect/utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { paths, WC_STORAGE_FILE } from "../../lib/config.js";
import { resetMachine } from "../../testing/wallet.js";
import { walletConnectStore } from "./storage.js";

/** A relay that agrees to everything and has nothing to say. The SDK looks for it when it loads. */
vi.hoisted(() => {
	class QuietSocket {
		readyState = 0;
		onopen = () => {};
		onclose = (_event: object) => {};
		onmessage = (_event: { data: string }) => {};

		constructor() {
			setImmediate(() => {
				this.readyState = 1;
				this.onopen();
			});
		}
		send(text: string): void {
			const { id, method } = JSON.parse(text) as { id: number; method?: string };
			const answer = JSON.stringify({ id, jsonrpc: "2.0", result: true });
			if (method) setImmediate(() => this.onmessage({ data: answer }));
		}
		close(): void {
			this.readyState = 3;
			this.onclose({});
		}
	}
	Object.assign(globalThis, { WebSocket: QuietSocket });
});

const FILE = join(paths.config, WC_STORAGE_FILE);

beforeEach(resetMachine);

describe("the store", () => {
	it("gives the next process what this one has put in", async () => {
		const store = walletConnectStore();
		// The SDK's record of what it has asked the wallet of one session.
		const requests = [
			{ id: 1, topic: "one" },
			{ id: 2, topic: "one" },
		];
		await store.setItem("requests", requests);
		await store.setItem("client", "id");
		await store.setItem("choice", { href: "wallet:" });
		await store.removeItem("choice");

		const next = walletConnectStore();

		await expect(next.getItem("requests")).resolves.toEqual(requests);
		await expect(next.getItem("client")).resolves.toBe("id");
		await expect(next.getItem("choice")).resolves.toBeUndefined();
		await expect(next.getKeys()).resolves.toEqual(["requests", "client"]);
		await expect(next.getEntries()).resolves.toHaveLength(2);
	});

	// What is in here signs as FibX in the user's wallet.
	it("is a file nobody else can read", async () => {
		await walletConnectStore().setItem("client", "id");

		expect(statSync(FILE).mode & 0o777).toBe(0o600);
	});

	it("starts over from a damaged file instead of wedging every command", async () => {
		mkdirSync(paths.config, { recursive: true });
		writeFileSync(FILE, "{ not json");
		const store = walletConnectStore();

		await expect(store.getKeys()).resolves.toEqual([]);
		await store.setItem("client", "id");

		await expect(walletConnectStore().getItem("client")).resolves.toBe("id");
	});

	// The SDK does not wait for most of its writes, so they come several at once.
	it("keeps all of what is written at the same time, and the last of each", async () => {
		const [one, other] = [walletConnectStore(), walletConnectStore()];
		const keys = Array.from({ length: 20 }, (_, i) => `key-${i}`);

		await Promise.all(
			keys.flatMap((key, i) => {
				const store = i % 2 ? one : other;
				return [store.setItem(key, "first"), store.setItem(key, "last")];
			})
		);

		const entries = await walletConnectStore().getEntries();
		expect(Object.fromEntries(entries)).toEqual(
			Object.fromEntries(keys.map((key) => [key, "last"]))
		);
	});

	// On a reconnect right after a new pairing, the SDK reads its list again.
	it("gives back what is still being written", async () => {
		const store = walletConnectStore();
		void store.setItem("requests", [{ id: 1 }]);
		void store.setItem("requests", [{ id: 1 }, { id: 2 }]);

		await expect(store.getItem("requests")).resolves.toEqual([{ id: 1 }, { id: 2 }]);
	});

	// The SDK is still at it when a logout has told the wallet.
	it("is gone after a logout, whatever was still being written", async () => {
		const store = walletConnectStore();
		void store.setItem("sessions", [{ topic: "one" }]);
		void store.setItem("client", "id");

		await walletConnectStore().destroy();

		expect(existsSync(FILE)).toBe(false);
	});
});

/** Root reads and writes regardless of the mode. */
describe.skipIf(process.getuid?.() === 0)("a store that cannot be written to", () => {
	afterEach(() => {
		chmodSync(paths.config, 0o700);
		if (existsSync(FILE)) chmodSync(FILE, 0o600);
	});

	/**
	 * The SDK does not catch what its writes throw, so a full disk ended the
	 * process, perhaps with a transaction open on the phone.
	 */
	it("does not stop the SDK, says so when asked, and catches up", async () => {
		const store = walletConnectStore();
		await store.setItem("client", "id");
		chmodSync(paths.config, 0o500);

		await expect(store.setItem("sessions", [{ topic: "one" }])).resolves.toBeUndefined();
		await expect(store.save()).rejects.toMatchObject({ code: "EACCES" });

		chmodSync(paths.config, 0o700);
		await expect(store.save()).resolves.toBeUndefined();
		await expect(walletConnectStore().getItem("sessions")).resolves.toEqual([{ topic: "one" }]);
	});

	// Every write puts back what it has read, so a file taken for an empty one
	// would lose every pairing in it.
	it("does not take a file it may not read for an empty one", async () => {
		const store = walletConnectStore();
		await store.setItem("client", "id");
		chmodSync(FILE, 0o000);

		await expect(store.getItem("client")).rejects.toMatchObject({ code: "EACCES" });
		await store.setItem("choice", "wallet");

		chmodSync(FILE, 0o600);
		await expect(store.getItem("client")).resolves.toBe("id");
	});
});

/**
 * The SDK reads its lists once and writes them back whole, as if no other
 * process had the file. An MCP server runs for days, and `fibx auth connect` and
 * `fibx auth logout` come and go beside it. This is the SDK itself.
 */
describe("two processes with one store", () => {
	const running: ISignClient[] = [];

	/** The SDK in a process of its own, which starts with everything that is on disk then. */
	async function start(): Promise<ISignClient> {
		const client = await SignClient.init({
			projectId: "test",
			relayUrl: "ws://127.0.0.1",
			storage: walletConnectStore(),
			logger: "silent",
			telemetryEnabled: false,
		});
		running.push(client);
		const { subscriber } = client.core.relayer;
		if (subscriber.hasAnyTopics) {
			await vi.waitFor(() => expect(subscriber.topics).not.toEqual([]));
		}
		return client;
	}

	beforeEach(() => void vi.stubEnv("DISABLE_GLOBAL_CORE", "true"));
	afterEach(async () => {
		for (const { core } of running.splice(0)) {
			core.heartbeat.stop();
			await core.relayer.transportClose();
		}
		vi.unstubAllEnvs();
	});

	const keyOf = (topic: string) => createHash("sha256").update(topic).digest("hex");
	const inDays = (days: number) => Math.floor(Date.now() / 1_000) + days * 24 * 60 * 60;

	/** What the SDK does when a wallet has approved a pairing. */
	async function pair({ core, session }: ISignClient, topic: string): Promise<void> {
		await core.crypto.setSymKey(keyOf(topic), topic);
		await core.relayer.subscribe(topic);
		const approved = { topic, namespaces: {}, expiry: inDays(7), self: {} };
		await session.set(topic, approved as SessionTypes.Struct);
	}
	const end = (client: ISignClient, topic: string) =>
		client.disconnect({ topic, reason: getSdkError("USER_DISCONNECTED") });

	/** The sessions that the next process can use: it needs their key, and has to hear the answers. */
	async function usable(): Promise<string[]> {
		const { core, session } = await start();
		const { topics } = core.relayer.subscriber;
		return session.keys.filter(
			(topic) => core.crypto.keychain.has(topic) && topics.includes(topic)
		);
	}

	it("keep a new pairing when the older one hears that its own is over", async () => {
		await pair(await start(), "old");
		const server = await start();
		const cli = await start();
		await pair(cli, "new");
		await end(cli, "old");

		await end(server, "old");

		await expect(usable()).resolves.toEqual(["new"]);
		expect(readFileSync(FILE, "utf-8")).not.toContain(keyOf("old"));
	});

	/**
	 * On every reconnect the SDK reads its subscriptions again, and soon gives up
	 * those it has no session for. The next transaction reached the phone, and the
	 * answer to it nobody.
	 */
	it("keep a new pairing when the older one reconnects", async () => {
		await pair(await start(), "old");
		const server = await start();
		await pair(await start(), "new");
		const { provider, subscriber } = server.core.relayer;

		await provider.connection.close();
		await vi.waitFor(() => expect(subscriber.topics).toContain("old"));
		server.core.heartbeat.events.emit("heartbeat_pulse");
		await vi.waitFor(() => expect(subscriber.topics).toEqual(["old"]));

		await expect(usable()).resolves.toEqual(["old", "new"]);
	});

	it("do not bring back what the other has logged out of", async () => {
		await pair(await start(), "old");
		const server = await start();
		await walletConnectStore().destroy();

		await pair(server, "new");

		expect(readFileSync(FILE, "utf-8")).not.toContain(keyOf("old"));
		await expect(usable()).resolves.toEqual(["new"]);
	});

	it("do not undo what the other has changed", async () => {
		await pair(await start(), "old");
		const server = await start();
		const cli = await start();
		const later = inDays(30);
		await cli.session.update("old", { expiry: later });

		await pair(server, "new");

		expect((await start()).session.get("old").expiry).toBe(later);
	});
});
