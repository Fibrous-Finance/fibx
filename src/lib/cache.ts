import { readFileSync } from "node:fs";
import { join } from "node:path";
import { paths, TOKEN_CACHE_TTL_MS } from "./config.js";
import { writePrivateFile } from "./files.js";

interface CacheEntry<T> {
	_cachedAt: number;
	data: T;
}

const cachePath = (key: string) => join(paths.cache, `${key}.json`);

export function readCache<T>(key: string, ttlMs: number = TOKEN_CACHE_TTL_MS): T | null {
	try {
		const entry = JSON.parse(readFileSync(cachePath(key), "utf-8")) as CacheEntry<T>;
		return Date.now() - entry._cachedAt > ttlMs ? null : entry.data;
	} catch {
		return null;
	}
}

/** Best effort: what was just fetched is still good when it cannot be kept. */
export function writeCache(key: string, data: unknown): void {
	try {
		const entry: CacheEntry<unknown> = { _cachedAt: Date.now(), data };
		writePrivateFile(cachePath(key), JSON.stringify(entry));
	} catch {
		// A read-only home directory. The next run fetches again.
	}
}
