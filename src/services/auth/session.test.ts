import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import type * as NodeFs from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { paths } from "../../lib/config.js";
import { ErrorCode } from "../../lib/errors.js";
import { withFileLock } from "../../lib/files.js";
import { FRIEND, importTestKey, resetMachine, WALLET, WALLET_KEY } from "../../testing/wallet.js";
import {
	clearSession,
	getPrivateKey,
	holdsImportedKey,
	loadSession,
	readableSession,
	requireSession,
	saveSession,
	type Session,
} from "./session.js";

/** A disk that runs out in the middle of a write, while `full` is set. */
const disk = vi.hoisted(() => ({ full: false }));
vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof NodeFs>();
	return {
		...fs,
		writeFileSync: (...[file, data, options]: Parameters<typeof fs.writeFileSync>) => {
			if (!disk.full) return fs.writeFileSync(file, data, options);
			fs.writeFileSync(file, String(data).slice(0, 10), options);
			throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
		},
	};
});

const SESSION_FILE = join(paths.config, "session.json");

function writeRaw(contents: string): void {
	mkdirSync(dirname(SESSION_FILE), { recursive: true });
	writeFileSync(SESSION_FILE, contents);
}
const readRaw = () => readFileSync(SESSION_FILE, "utf-8");
/** A key that is encrypted again gets to the file under this lock, after it was returned. */
const written = () => withFileLock(SESSION_FILE, () => {});

const token = (claims: object) =>
	["header", Buffer.from(JSON.stringify(claims)).toString("base64url"), "signature"].join(".");
const inSeconds = (seconds: number) => Math.floor(Date.now() / 1000) + seconds;

const privySession = (userJwt: string): Session => ({
	walletAddress: WALLET,
	walletId: "wallet-1",
	userJwt,
	createdAt: "2026-12-01T00:00:00.000Z",
	type: "privy",
});

beforeEach(resetMachine);

afterEach(() => {
	vi.unstubAllEnvs();
	disk.full = false;
});

describe("no session", () => {
	/**
	 * The message is read on two surfaces. A person at a terminal is served by
	 * `auth setup`, which asks instead of steering everyone to Privy. An agent is
	 * not: that command refuses without a terminal, so it needs the others.
	 */
	it("is a missing file, and says every way to get one", () => {
		expect(loadSession()).toBeNull();
		expect(holdsImportedKey()).toBe(false);
		for (const command of ["setup", "connect", "login <email>", "import"]) {
			expect(() => requireSession()).toThrow(`fibx auth ${command}`);
		}
	});
});

/**
 * "Not authenticated" would send someone to sign in again, over the file that
 * may hold the only copy of an imported key.
 */
describe("a session file that cannot be read", () => {
	const DAMAGED = [
		["cut off", '{"walletAddress": "0x7099'],
		["empty", ""],
		["not a session", '{"walletAddress": "me", "createdAt": ""}'],
	] as const;

	it.each(DAMAGED)("is an error that names it, not an absence: %s", (_how, contents) => {
		writeRaw(contents);

		for (const read of [loadSession, readableSession, requireSession]) {
			expect(read).toThrow(
				expect.objectContaining({
					code: ErrorCode.WALLET_ERROR,
					message: expect.stringContaining(SESSION_FILE),
				})
			);
		}
		expect(readRaw()).toBe(contents);
	});

	it("counts as one that holds an imported key", () => {
		writeRaw(DAMAGED[0][1]);

		expect(holdsImportedKey()).toBe(true);
	});
});

describe("a Privy session", () => {
	// It used to be deleted at the first attempt to sign, and the address with it.
	it("that has expired still says whose it is, and does not sign", () => {
		saveSession(privySession(token({ exp: inSeconds(-60) })));
		const before = readRaw();

		expect(readableSession().walletAddress).toBe(WALLET);
		expect(requireSession).toThrow(
			expect.objectContaining({
				code: ErrorCode.SESSION_EXPIRED,
				message: expect.stringContaining("fibx auth login <email>"),
			})
		);
		expect(readRaw()).toBe(before);
	});

	it.each([
		["hours left", token({ exp: inSeconds(3_600) })],
		["no expiry", token({})],
		// The server decides about a token FibX cannot read.
		["no claims it can read", "opaque"],
	])("is good for signing with %s", (_what, userJwt) => {
		saveSession(privySession(userJwt));

		expect(requireSession().walletId).toBe("wallet-1");
	});

	// Signing takes a round trip or two after the check.
	it("counts as expired shortly before it is", () => {
		saveSession(privySession(token({ exp: inSeconds(60) })));

		expect(requireSession).toThrow(
			expect.objectContaining({ code: ErrorCode.SESSION_EXPIRED })
		);
	});
});

describe("an imported key", () => {
	it("is on disk only encrypted, in a file nobody else can read", () => {
		importTestKey();

		expect(readRaw()).not.toContain(WALLET_KEY.slice(2));
		expect(statSync(SESSION_FILE).mode & 0o777).toBe(0o600);
		expect(getPrivateKey(requireSession())).toBe(WALLET_KEY);
	});

	// As 0.9 left it, and nothing writes the file again until the next login.
	it("does not stay in a file that others could read", () => {
		importTestKey();
		chmodSync(SESSION_FILE, 0o644);

		loadSession();

		expect(statSync(SESSION_FILE).mode & 0o777).toBe(0o600);
	});

	describe("stored in the clear by an early version", () => {
		const legacy = JSON.stringify({
			walletAddress: WALLET,
			createdAt: "2026-01-01T00:00:00.000Z",
			type: "private-key",
			privateKey: WALLET_KEY,
		});

		it("is encrypted the first time it is read", async () => {
			writeRaw(legacy);

			expect(getPrivateKey(loadSession()!)).toBe(WALLET_KEY);
			await written();

			expect(readRaw()).not.toContain(WALLET_KEY.slice(2));
			expect(getPrivateKey(loadSession()!)).toBe(WALLET_KEY);
		});

		it("survives a disk that is full at that moment", async () => {
			writeRaw(legacy);
			disk.full = true;

			expect(getPrivateKey(loadSession()!)).toBe(WALLET_KEY);
			await written();

			expect(readRaw()).toBe(legacy);
			expect(readdirSync(paths.config)).toEqual(["session.json"]);
		});

		it("does not come back after a logout", async () => {
			writeRaw(legacy);

			loadSession();
			clearSession();
			await written();

			expect(loadSession()).toBeNull();
		});
	});

	// Stretching a passphrase is slow on purpose, and slower on a busy machine.
	describe("under a passphrase that was only hashed", { timeout: 30_000 }, () => {
		const PASSPHRASE = "correct horse battery staple";
		/** As every version through 0.10 stored it. */
		const HASHED =
			"9240859db0ac6fd379b2bfe553b61ad76a3be504bcc9492f6187b80e041176eafa0af53460dcca599e74d2cc0339110fc54dd0a9d5dd32ec0aec00e861cf9918ad39925960ad7855511e65a8b13e765ca4b78905b4713eeca1a3c40069a8";

		beforeEach(() => {
			vi.stubEnv("FIBX_SESSION_SECRET", PASSPHRASE);
			importTestKey({ privateKey: undefined, encryptedPrivateKey: HASHED });
		});

		it("is encrypted anew the first time it is used", async () => {
			expect(getPrivateKey(requireSession())).toBe(WALLET_KEY);
			await written();

			expect(readRaw()).not.toContain(HASHED);
			expect(getPrivateKey(requireSession())).toBe(WALLET_KEY);
		});

		it("still signs when it cannot be written back", async () => {
			disk.full = true;

			expect(getPrivateKey(requireSession())).toBe(WALLET_KEY);
			await written();

			expect(readRaw()).toContain(HASHED);
		});

		/**
		 * That takes a third of a second. `fibx auth import` and `fibx auth logout`
		 * reported success in that time, and the old key was back a moment later.
		 */
		it.each([
			["a key that was imported", () => importTestKey({ walletAddress: FRIEND })],
			["a logout", clearSession],
		])("does not undo %s meanwhile", async (_what, elsewhere) => {
			const session = requireSession();
			elsewhere();
			const now = loadSession();

			expect(getPrivateKey(session)).toBe(WALLET_KEY);
			await written();

			expect(loadSession()).toEqual(now);
		});
	});
});

describe("saving a session", () => {
	/**
	 * A plain write empties the file before it fills it. On a full disk that left
	 * nothing where the only copy of an imported key had been.
	 */
	it("leaves the old one whole when the disk is full", () => {
		importTestKey();
		const before = readRaw();
		disk.full = true;

		expect(() => saveSession({ ...privySession("a.b.c"), walletAddress: FRIEND })).toThrow(
			"no space left"
		);

		expect(readRaw()).toBe(before);
		expect(readdirSync(paths.config).sort()).toEqual(["encryption-key", "session.json"]);
	});
});

describe("clearing the session", () => {
	it("is done when there is none", () => {
		expect(clearSession).not.toThrow();
	});

	/**
	 * Swallowed, `auth logout` said "Session cleared" with the key still on disk.
	 * Root may delete it regardless.
	 */
	it.skipIf(process.getuid?.() === 0)("fails when the file cannot be deleted", () => {
		importTestKey();
		chmodSync(paths.config, 0o500);
		try {
			expect(clearSession).toThrow(expect.objectContaining({ code: "EACCES" }));
			expect(existsSync(SESSION_FILE)).toBe(true);
		} finally {
			chmodSync(paths.config, 0o700);
		}
	});
});
