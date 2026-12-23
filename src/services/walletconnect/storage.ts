import { join } from "node:path";
import type { IKeyValueStorage } from "@walletconnect/keyvaluestorage";
import { z } from "zod";
import { paths, WC_STORAGE_FILE } from "../../lib/config.js";
import {
	errnoOf,
	readPrivateFile,
	removePrivateFile,
	withFileLock,
	writePrivateFile,
} from "../../lib/files.js";

/** What this process does to the store, in order: the SDK does not wait for its writes. */
let turn: Promise<unknown> = Promise.resolve();

function inTurn<T>(work: () => T | Promise<T>): Promise<T> {
	const done = turn.then(work);
	turn = done.catch(() => {});
	return done;
}

/** One of the SDK's collections, by what it tells the entries apart by. */
type Entries = Map<string, unknown>;

/**
 * The SDK keeps its keys and messages in objects and the rest in lists. The
 * records of requests all name the topic of their session, so an id goes first.
 * Null for what is not a collection.
 */
function entriesOf(value: unknown): Entries | null {
	if (typeof value !== "object" || value === null) return null;
	if (!Array.isArray(value)) return new Map(Object.entries(value));
	const entries: Entries = new Map();
	for (const entry of value as ({ id?: unknown; topic?: unknown; target?: unknown } | null)[]) {
		const id = entry?.id ?? entry?.topic ?? entry?.target;
		if (id === undefined) return null;
		entries.set(String(id), entry);
	}
	return entries;
}

/** Back into the shape that `like` has. */
function collect(like: unknown, entries: Entries): unknown {
	return Array.isArray(like) ? [...entries.values()] : Object.fromEntries(entries);
}

/** As much of the SDK's record of a session as tells whether it still is one. */
const storedSessions = z.array(z.object({ topic: z.string(), expiry: z.number() }));

/**
 * SignClient's default Node storage writes into the working directory. Pairing
 * keys are secret material, so this keeps them beside session.json with the
 * same 0600 mode.
 *
 * The SDK takes itself for the only one there: it reads its lists once, keeps
 * them in memory and writes them back whole. A running MCP server would put its
 * own over the pairing that `fibx auth connect` has just made beside it. So a
 * write carries over only what this process has added, changed or deleted, and a
 * later read shows it nothing that another process has added: the SDK gives up
 * whatever it finds there without having a session for it.
 */
export class FileKeyValueStorage implements IKeyValueStorage {
	private readonly file: string;
	/** By collection, the entries this process has, as they last were on disk. */
	private readonly known = new Map<string, Map<string, string>>();
	/** What has been set since the last write that worked. */
	private readonly unsaved = new Map<string, unknown>();

	constructor(file: string) {
		this.file = file;
	}

	private read(): Record<string, unknown> {
		let raw: string;
		try {
			raw = readPrivateFile(this.file);
		} catch (error) {
			// Only a missing store is empty. The next write puts back what this
			// returns, so reading a busy or forbidden file as {} would erase
			// every pairing in it.
			if (errnoOf(error) === "ENOENT") return {};
			throw error;
		}
		try {
			return JSON.parse(raw) as Record<string, unknown>;
		} catch {
			// Corrupt: an empty store lets pairing start over rather than
			// wedging the CLI on a file the user cannot see.
			return {};
		}
	}

	private write(): void {
		const data = this.read();
		for (const [key, value] of this.unsaved) data[key] = this.merged(key, value, data[key]);
		writePrivateFile(this.file, JSON.stringify(data));

		for (const [key, value] of this.unsaved) {
			const entries = entriesOf(value) ?? [];
			this.known.set(key, new Map([...entries].map(([id, e]) => [id, JSON.stringify(e)])));
		}
		this.unsaved.clear();
	}

	private merged(key: string, value: unknown, stored: unknown): unknown {
		const ours = entriesOf(value);
		if (!ours) return value;
		const known = this.known.get(key) ?? new Map<string, string>();
		const entries = entriesOf(stored) ?? new Map<string, unknown>();
		for (const id of known.keys()) {
			if (!ours.has(id)) entries.delete(id);
		}
		// What is as it was stays as the file has it: gone, if another process
		// has ended that session.
		for (const [id, entry] of ours) {
			if (JSON.stringify(entry) !== known.get(id)) entries.set(id, entry);
		}
		return collect(value, entries);
	}

	/**
	 * Whether the wallet at the other end of a session is still connected, going
	 * by the SDK's own records. Starting the SDK to ask it would connect to the
	 * relay.
	 */
	hasSession(topic: string | undefined): boolean {
		return Object.entries(this.read())
			.filter(([key]) => key.endsWith("//session")) // "wc@2:client:0.3//session"
			.flatMap(([, sessions]) => storedSessions.safeParse(sessions).data ?? [])
			.some((session) => session.topic === topic && session.expiry * 1000 > Date.now());
	}

	/** Puts on disk what is not there yet, or throws what is in the way. */
	async save(): Promise<void> {
		await inTurn(async () => {
			if (this.unsaved.size > 0) await withFileLock(this.file, () => this.write());
		});
	}

	async getKeys(): Promise<string[]> {
		return inTurn(() => Object.keys(this.read()));
	}

	async getEntries<T = unknown>(): Promise<[string, T][]> {
		return inTurn(() => Object.entries(this.read()) as [string, T][]);
	}

	async getItem<T = unknown>(key: string): Promise<T | undefined> {
		return inTurn(() => {
			const value = this.read()[key];
			const entries = entriesOf(value ?? []);
			if (!entries) return value as T;

			const before = this.known.get(key);
			const known = before ?? new Map<string, string>();
			this.known.set(key, known);
			for (const [id, entry] of entries) {
				if (before && !before.has(id)) entries.delete(id);
				else known.set(id, JSON.stringify(entry));
			}
			return value === undefined ? undefined : (collect(value, entries) as T);
		});
	}

	/**
	 * Does not throw. The SDK has everything in memory and can go on without the
	 * file, but it waits for few of its writes: a full disk would end the process
	 * with an unhandled rejection, perhaps with a transaction open on the phone.
	 * `save` is for whoever has to know.
	 */
	async setItem<T = unknown>(key: string, value: T): Promise<void> {
		this.unsaved.set(key, value);
		await this.save().catch(() => {});
	}

	async removeItem(key: string): Promise<void> {
		await this.setItem(key, undefined);
	}

	/**
	 * Removes the whole store. Logging out has to leave nothing behind: what is
	 * in here is symmetric keys, session topics and pairing material, and it
	 * would otherwise sit in the config directory indefinitely.
	 */
	async destroy(): Promise<void> {
		await inTurn(() => withFileLock(this.file, () => removePrivateFile(this.file)));
	}
}

/**
 * SignClient's key-value store — symmetric keys, session topics, pairing
 * material — kept beside session.json at 0600 rather than in the working
 * directory. One place builds it so one place knows where it is.
 */
export function walletConnectStore(): FileKeyValueStorage {
	return new FileKeyValueStorage(join(paths.config, WC_STORAGE_FILE));
}
