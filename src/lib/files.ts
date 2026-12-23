import { randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ErrorCode, FibxError } from "./errors.js";

/** Node's code for a failed file operation: ENOENT, EACCES and the like. */
export function errnoOf(error: unknown): string | undefined {
	return error instanceof Error && "code" in error && typeof error.code === "string"
		? error.code
		: undefined;
}

/**
 * Replaces a file in one step, readable by its owner only.
 *
 * Everything in the config directory is either a secret or decides what gets
 * signed, and a plain write truncates before it writes: a full disk or a crash
 * between the two left an empty session.json where the only copy of an imported
 * key had been. The new content is complete on disk before it takes the name.
 */
export function writePrivateFile(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const target = resolveLink(path);
	const temporary = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		const fd = openSync(temporary, "wx", 0o600);
		try {
			// Not writeSync: on a full disk that writes what fits and reports it as
			// a number nobody reads.
			writeFileSync(fd, content);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(temporary, target);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
	// The mode above belongs to a new file; this one may have replaced a file on
	// a filesystem that keeps the old entry's.
	chmodSync(target, 0o600);
}

/**
 * Reads a file that is nobody else's business, and makes it so: older versions
 * left some of them readable to every user of the machine, and so does an editor.
 * What the owner may do with it stays as it is.
 */
export function readPrivateFile(path: string): string {
	const content = readFileSync(path, "utf-8");
	try {
		const { mode } = statSync(path);
		if ((mode & 0o077) !== 0) chmodSync(path, mode & 0o700);
	} catch {
		// Not ours to change, or a read-only disk. It could be read.
	}
	return content;
}

/** Deletes a file and, through a link, what it points to: the secret is over there. */
export function removePrivateFile(path: string): void {
	rmSync(resolveLink(path), { force: true });
	rmSync(path, { force: true });
}

/** People keep config in a dotfiles repo: write through the link rather than over it. */
function resolveLink(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** Whoever holds a lock keeps touching it, so one that is this old was left by a process that died. */
const LOCK_TOUCH_MS = 1_000;
const LOCK_STALE_MS = 10_000;
/** Longer than it takes to be sure of that. */
const LOCK_WAIT_MS = 15_000;
const LOOK_AGAIN_MS = 25;
/**
 * Or the whole machine was asleep, and its holder with it. So a lock has to be
 * found that old this many times in a row, which gives a holder that has woken up
 * the time to touch it.
 */
const STALE_LOOKS = (2.5 * LOCK_TOUCH_MS) / LOOK_AGAIN_MS;

/**
 * Runs `work` while no other FibX process holds the same lock. The CLI and the
 * MCP server share one config directory and routinely run at once.
 */
export async function withFileLock<T>(path: string, work: () => T | Promise<T>): Promise<T> {
	const release = await takeLock(path);
	try {
		return await work();
	} finally {
		release();
	}
}

/**
 * The lock itself, and the function that gives it back. For a caller that can go
 * on without one, where the directory cannot be written to.
 *
 * mkdir is the primitive because it is atomic everywhere, network filesystems
 * included.
 */
export async function takeLock(path: string, waitMs = LOCK_WAIT_MS): Promise<() => void> {
	const lock = `${path}.lock`;
	/** In it, to tell this lock from the next one in its place. */
	const mark = join(lock, randomBytes(8).toString("hex"));
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });

	let staleLooks = 0;
	for (const deadline = Date.now() + waitMs; !acquire(lock, mark);) {
		staleLooks = isStale(lock) ? staleLooks + 1 : 0;
		if (staleLooks > STALE_LOOKS && removeStale(lock)) continue;
		if (Date.now() > deadline) {
			throw new FibxError(
				ErrorCode.WALLET_ERROR,
				`Another FibX process is holding ${lock}. If none is running, delete it and retry.`
			);
		}
		await sleep(LOOK_AGAIN_MS);
	}

	const touching = setInterval(() => {
		try {
			if (existsSync(mark)) utimesSync(lock, new Date(), new Date());
		} catch {
			// Somebody deleted it by hand.
		}
	}, LOCK_TOUCH_MS);
	touching.unref();

	const release = () => {
		clearInterval(touching);
		process.off("exit", release);
		// A process that was suspended may have lost it, and what is there now is
		// somebody else's.
		if (existsSync(mark)) rmSync(lock, { recursive: true, force: true });
	};
	// Ctrl-C included, or the next command would wait for it to go stale.
	process.on("exit", release);
	return release;
}

/** False when another process has it. */
function acquire(lock: string, mark: string): boolean {
	try {
		mkdirSync(lock);
	} catch (error) {
		if (errnoOf(error) === "EEXIST") return false;
		throw error;
	}
	try {
		mkdirSync(mark);
	} catch (error) {
		rmSync(lock, { recursive: true, force: true });
		throw error;
	}
	return true;
}

function isStale(lock: string): boolean {
	try {
		return Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS;
	} catch {
		// Released between the two calls; the next mkdir takes it.
		return false;
	}
}

/**
 * One process at a time, and only after another look. Of two that find the same
 * dead lock, the second would otherwise remove the one the first has just taken
 * in its place, and both would be in.
 */
function removeStale(lock: string): boolean {
	const claim = `${lock}.stale`;
	try {
		mkdirSync(claim);
	} catch (error) {
		if (errnoOf(error) !== "EEXIST") throw error;
		// What follows takes no time, so whoever left it that long ago died in there.
		if (isStale(claim)) rmSync(claim, { recursive: true, force: true });
		return false;
	}
	try {
		if (!isStale(lock)) return false;
		rmSync(lock, { recursive: true, force: true });
		return true;
	} finally {
		rmSync(claim, { recursive: true, force: true });
	}
}
