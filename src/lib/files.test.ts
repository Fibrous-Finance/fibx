import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import type * as Fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removePrivateFile, takeLock, withFileLock, writePrivateFile } from "./files.js";

/**
 * What another process does right after this one has looked at a file. Nothing
 * else can stand in for it: here, looking and acting on it are one step.
 */
const elsewhere = vi.hoisted(() => ({ afterLook: () => {} }));
vi.mock("node:fs", async (original) => {
	const fs = await original<typeof Fs>();
	const statSync = new Proxy(fs.statSync, {
		apply(look, self, args) {
			const stats: unknown = Reflect.apply(look, self, args);
			elsewhere.afterLook();
			return stats;
		},
	});
	return { ...fs, statSync };
});

let directory: string;
let file: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "fibx-files-"));
	file = join(directory, "session.json");
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const modeOf = (path: string) => statSync(path).mode & 0o777;
const read = (path = file) => readFileSync(path, "utf-8");

describe("writePrivateFile", () => {
	it("makes the directory on a machine that has never run FibX, for its owner only", () => {
		const config = join(directory, "Preferences", "fibx");

		writePrivateFile(join(config, "session.json"), "secret");

		expect(read(join(config, "session.json"))).toBe("secret");
		expect(modeOf(config)).toBe(0o700);
		expect(modeOf(join(config, "session.json"))).toBe(0o600);
	});

	// A mode given to a write only counts when the write creates the file.
	it("closes a file others could read", () => {
		writeFileSync(file, "old", { mode: 0o644 });

		writePrivateFile(file, "new");

		expect(read()).toBe("new");
		expect(modeOf(file)).toBe(0o600);
	});

	// People keep their config in a dotfiles repository.
	it("writes through a link rather than over it", () => {
		const dotfiles = join(directory, "dotfiles");
		mkdirSync(dotfiles);
		writeFileSync(join(dotfiles, "policy.json"), "old", { mode: 0o644 });
		symlinkSync(join(dotfiles, "policy.json"), file);

		writePrivateFile(file, "new");

		expect(lstatSync(file).isSymbolicLink()).toBe(true);
		expect(read(join(dotfiles, "policy.json"))).toBe("new");
		expect(modeOf(join(dotfiles, "policy.json"))).toBe(0o600);
	});
});

describe("removePrivateFile", () => {
	it("takes what a link points to along, over other links too", () => {
		const secret = join(directory, "dotfiles.json");
		writeFileSync(secret, "secret");
		symlinkSync(secret, join(directory, "between"));
		symlinkSync(join(directory, "between"), file);

		removePrivateFile(file);

		expect(readdirSync(directory)).toEqual(["between"]);
	});

	it("is done when there is nothing, or a link to nothing", () => {
		expect(() => removePrivateFile(file)).not.toThrow();

		symlinkSync(join(directory, "gone"), file);
		removePrivateFile(file);

		expect(readdirSync(directory)).toEqual([]);
	});
});

/** The file may hold the only copy of a private key. */
describe("writePrivateFile when it cannot finish", () => {
	/**
	 * On a disk with some room left the system writes what fits and reports how
	 * much that was, instead of failing. That part of a session once went over the
	 * whole one. A limit on the size of files does the same to a single process.
	 */
	it.skipIf(process.platform === "win32")(
		"leaves the old content when the disk is full",
		() => {
			writeFileSync(file, "old");
			const script = `
			const { writePrivateFile } = await import(${JSON.stringify(new URL("./files.ts", import.meta.url).href)});
			try {
				writePrivateFile(${JSON.stringify(file)}, "new ".repeat(50_000));
				console.log("written");
			} catch (error) {
				console.log(error.code);
			}
		`;
			const node = [process.execPath, "--import", "tsx", "--input-type=module", "-e", script];

			const { stdout, stderr } = spawnSync(
				"sh",
				["-c", 'ulimit -f 8 && exec "$@"', "sh", ...node],
				{
					cwd: new URL("../..", import.meta.url),
					// tsx keeps a cache in the temporary directory, and must not fill the
					// real one with halves of files.
					env: { ...process.env, TMPDIR: join(directory, "tmp") },
					encoding: "utf-8",
				}
			);

			expect(stdout.trim(), stderr).toBe("EFBIG");
			expect(read()).toBe("old");
			expect(readdirSync(directory).filter((name) => name.startsWith("session"))).toEqual([
				"session.json",
			]);
		},
		30_000
	);

	it("leaves nothing behind when the new file cannot take the old one's place", () => {
		mkdirSync(file);
		writeFileSync(join(file, "keep"), "old");

		expect(() => writePrivateFile(file, "new")).toThrow();

		expect(read(join(file, "keep"))).toBe("old");
		expect(readdirSync(directory)).toEqual(["session.json"]);
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"leaves the old content when the directory is read-only, and says so",
		() => {
			writeFileSync(file, "old");
			chmodSync(directory, 0o500);
			try {
				expect(() => writePrivateFile(file, "new")).toThrow(/EACCES|EPERM/);
				expect(read()).toBe("old");
			} finally {
				chmodSync(directory, 0o700);
			}
		}
	);
});

describe("withFileLock", () => {
	const lock = () => `${file}.lock`;
	/** A lock some process took this long ago. */
	const leave = (seconds: number) => {
		mkdirSync(lock());
		const then = Date.now() / 1000 - seconds;
		utimesSync(lock(), then, then);
	};
	afterEach(() => void vi.useRealTimers());

	it("lets one in at a time, and each of them in", async () => {
		let inside = 0;
		const most: number[] = [];

		const results = await Promise.all(
			[1, 2, 3, 4].map((n) =>
				withFileLock(file, async () => {
					most.push(++inside);
					await sleep(5);
					inside -= 1;
					return n;
				})
			)
		);

		expect(most).toEqual([1, 1, 1, 1]);
		expect(results).toEqual([1, 2, 3, 4]);
	});

	it("is free again after the work failed", async () => {
		const failure = new Error("no");

		await expect(withFileLock(file, () => Promise.reject(failure))).rejects.toBe(failure);
		await expect(
			withFileLock(file, () => {
				throw failure;
			})
		).rejects.toBe(failure);

		expect(existsSync(lock())).toBe(false);
	});

	it("works before there is a config directory", async () => {
		const path = join(directory, "never", "seen", "policy.json");

		await expect(withFileLock(path, () => "done")).resolves.toBe("done");
	});

	// Killed in the middle, a process leaves its lock behind for good.
	it("takes over from a process that died", async () => {
		leave(16);

		await expect(withFileLock(file, () => "done")).resolves.toBe("done");
		// Or the next one to die would hold it for good.
		expect(readdirSync(directory)).toEqual([]);
	});

	// Two processes find the same dead lock. The slower one removed what the
	// faster one had put in its place, and both were in: 4 times in 100.
	it("does not take over from one that has just taken over", async () => {
		leave(60);
		elsewhere.afterLook = () => {
			elsewhere.afterLook = () => {};
			rmSync(lock(), { recursive: true });
			mkdirSync(lock());
		};
		const work = vi.fn(() => "done");

		const attempt = withFileLock(file, work);
		await sleep(100);
		expect(work).not.toHaveBeenCalled();

		rmSync(lock(), { recursive: true });
		await expect(attempt).resolves.toBe("done");
	});

	it("leaves a dead lock to whoever is already removing it", async () => {
		leave(60);
		mkdirSync(`${lock()}.stale`);
		const work = vi.fn(() => "done");

		const attempt = withFileLock(file, work);
		await sleep(100);
		expect(existsSync(lock())).toBe(true);
		expect(work).not.toHaveBeenCalled();

		rmSync(`${lock()}.stale`, { recursive: true });
		await expect(attempt).resolves.toBe("done");
	});

	// Only a process that dies in the middle of removing one leaves this, and then
	// nobody could ever remove one again.
	it("takes over from whoever died while it was removing it", async () => {
		leave(60);
		const claim = `${lock()}.stale`;
		mkdirSync(claim);
		utimesSync(claim, 0, 0);

		await expect(withFileLock(file, () => "done")).resolves.toBe("done");
		expect(readdirSync(directory)).toEqual([]);
	});

	it("does not take over from one that may be alive, and names what is in the way", async () => {
		leave(5);

		await expect(takeLock(file, 100)).rejects.toThrow(lock());

		expect(existsSync(lock())).toBe(true);
	});

	// A laptop that was asleep: the holder has not touched it for hours, and goes on.
	it("gives a holder that has just woken up the time to say so", async () => {
		leave(3_600);
		const work = vi.fn(() => "done");

		const attempt = withFileLock(file, work);
		await sleep(1_000);
		const now = Date.now() / 1000;
		utimesSync(lock(), now, now);
		await sleep(3_000);
		expect(work).not.toHaveBeenCalled();

		rmSync(lock(), { recursive: true });
		await expect(attempt).resolves.toBe("done");
	}, 10_000);

	// It let a third one in while the second was at work.
	it("is not given back by one that had lost it", async () => {
		const release = await takeLock(file);
		rmSync(lock(), { recursive: true });
		mkdirSync(lock());

		release();

		expect(existsSync(lock())).toBe(true);
	});
});
