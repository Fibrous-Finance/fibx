import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	statSync,
	writeFileSync,
} from "node:fs";
import type * as NodeFs from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { paths } from "../../lib/config.js";
import { ErrorCode } from "../../lib/errors.js";
import { HASHED_KEY, PASSPHRASE, resetMachine, WALLET_KEY } from "../../testing/wallet.js";
import { decryptPrivateKey, encryptPrivateKey } from "./crypto.js";

// linkSync passes through unless a test sets a failure code, to stand in for a
// filesystem without hard links.
const linkFailure = vi.hoisted(() => ({ code: null as string | null }));
vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof NodeFs>();
	return {
		...fs,
		linkSync: (...args: Parameters<typeof fs.linkSync>) => {
			if (linkFailure.code) {
				throw Object.assign(new Error("link not supported"), { code: linkFailure.code });
			}
			return fs.linkSync(...args);
		},
	};
});

const KEY_FILE = join(paths.config, "encryption-key");
const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);
const HEX_SECRET = `${"c0ffee".repeat(10)}0123`;

/**
 * WALLET_KEY as released versions stored it. Never to be regenerated: a format or
 * a cost parameter changed without a way to read these locks people out of what
 * may be the only copy of their key.
 */
const STORED = {
	/** Under PASSPHRASE, stretched with scrypt. */
	stretched:
		"scrypt1:12fd5bb422dbc9dce3ebd8fc20e97f48:01bd75e18a5508a3625c5e7909f7bbea1fb67993eded37abf2e53564a9494e0f049c1fa39bab4f81492cd176a43538dd6abf8b78a80e7c97d125f3dfd200264dbd4d2af9d519b2a83cf5bcca0c71887c1f54943ca8979af2fb1c46ff928f",
	/** Under PASSPHRASE, hashed once, through 0.10. */
	hashed: HASHED_KEY,
	/** Under HEX_SECRET, which is the key itself. */
	hex: "04a8de22aa18d2041b19b8b0f04044d1260b21cb275376e81f15b0831d77d2dd13e04801c833a078d3bf1dfe771852c2fafb660b60c47dd490d7ad782cef3c72c8e136d366740a1bece5f6f4c7f1ff56c9264221192a200f09aef289461c",
};

function writeKeyFile(contents: string): void {
	mkdirSync(paths.config, { recursive: true });
	writeFileSync(KEY_FILE, contents, "utf-8");
}

const useSecret = (secret: string) => vi.stubEnv("FIBX_SESSION_SECRET", secret);

/** For tests that stretch a passphrase, which is slow on purpose, on a busy machine. */
const SLOW = { timeout: 30_000 };

beforeEach(resetMachine);

afterEach(() => {
	vi.unstubAllEnvs();
	linkFailure.code = null;
});

describe("first run", () => {
	it("creates the key file 0600 and round-trips through it", () => {
		const encrypted = encryptPrivateKey(WALLET_KEY);

		expect(readFileSync(KEY_FILE, "utf-8")).toMatch(/^[0-9a-f]{64}$/);
		expect(statSync(KEY_FILE).mode & 0o777).toBe(0o600);
		expect(decryptPrivateKey(encrypted)).toBe(WALLET_KEY);
	});

	it("leaves no temporary file behind, in a directory only its owner can list", () => {
		encryptPrivateKey(WALLET_KEY);

		expect(readdirSync(paths.config)).toEqual(["encryption-key"]);
		expect(statSync(paths.config).mode & 0o777).toBe(0o700);
	});

	it("reuses the key it created instead of making another", () => {
		encryptPrivateKey(WALLET_KEY);
		const first = readFileSync(KEY_FILE, "utf-8");

		encryptPrivateKey(WALLET_KEY);

		expect(readFileSync(KEY_FILE, "utf-8")).toBe(first);
	});

	// exFAT and some SMB mounts have no hard links; link() fails with a code
	// other than EEXIST and `fibx auth import` could not work at all.
	it("falls back to an exclusive create where hard links are unsupported", () => {
		linkFailure.code = "EPERM";

		const encrypted = encryptPrivateKey(WALLET_KEY);

		expect(readFileSync(KEY_FILE, "utf-8")).toMatch(/^[0-9a-f]{64}$/);
		expect(statSync(KEY_FILE).mode & 0o777).toBe(0o600);
		expect(readdirSync(paths.config)).toEqual(["encryption-key"]);
		expect(decryptPrivateKey(encrypted)).toBe(WALLET_KEY);
	});
});

describe("an existing key file", () => {
	it("is re-tightened to 0600 when it is loose", () => {
		writeKeyFile(KEY_A);
		chmodSync(KEY_FILE, 0o644);

		encryptPrivateKey(WALLET_KEY);

		expect(statSync(KEY_FILE).mode & 0o777).toBe(0o600);
	});
});

/**
 * The key file used to be overwritten with a fresh key whenever it did not
 * hold 64 hex characters, which made every imported key undecryptable and
 * destroyed the one file that might have recovered it.
 */
describe("an invalid key file", () => {
	const damaged = `${KEY_A.slice(0, 40)}\n`; // a truncated write

	it("is left byte for byte unchanged when encrypting", () => {
		writeKeyFile(damaged);

		expect(() => encryptPrivateKey(WALLET_KEY)).toThrow(
			expect.objectContaining({ code: ErrorCode.DECRYPTION_FAILED })
		);
		expect(readFileSync(KEY_FILE, "utf-8")).toBe(damaged);
	});

	it("is left byte for byte unchanged when decrypting, and the error names it", () => {
		writeKeyFile(KEY_A);
		const encrypted = encryptPrivateKey(WALLET_KEY);
		writeKeyFile(damaged);

		let thrown: unknown;
		try {
			decryptPrivateKey(encrypted);
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toMatchObject({ code: ErrorCode.DECRYPTION_FAILED });
		const message = (thrown as Error).message;
		expect(message).toContain(KEY_FILE);
		expect(message).toContain("cannot be decrypted");
		expect(message).toContain("FIBX_SESSION_SECRET");
		expect(message).toContain("fibx auth import");
		expect(readFileSync(KEY_FILE, "utf-8")).toBe(damaged);
	});
});

describe("FIBX_SESSION_SECRET", SLOW, () => {
	it.each([
		["a passphrase", PASSPHRASE, STORED.stretched],
		["a passphrase, through 0.10", PASSPHRASE, STORED.hashed],
		["64 hex characters", HEX_SECRET, STORED.hex],
	])("opens what was stored under it as %s", (_what, secret, stored) => {
		useSecret(secret);

		expect(decryptPrivateKey(stored)).toBe(WALLET_KEY);
	});

	it("is used instead of a key file, which is not created", () => {
		useSecret(HEX_SECRET);

		expect(decryptPrivateKey(encryptPrivateKey(WALLET_KEY))).toBe(WALLET_KEY);
		expect(existsSync(KEY_FILE)).toBe(false);
	});

	/**
	 * People choose weak ones. Hashed once and unsalted, a copied session.json
	 * could be tried against a dictionary at billions of guesses a second, and
	 * against everybody's session at once.
	 */
	it("is salted, and not merely hashed, when it is a passphrase", () => {
		useSecret(PASSPHRASE);
		const [first, second] = [encryptPrivateKey(WALLET_KEY), encryptPrivateKey(WALLET_KEY)];
		const [, salt, body] = first.split(":");

		expect(second.split(":")[1]).not.toBe(salt);
		// The body alone is what one round of SHA-256 used to open.
		expect(() => decryptPrivateKey(body!)).toThrow(/not the key it was encrypted with/);
		expect([first, second].map(decryptPrivateKey)).toEqual([WALLET_KEY, WALLET_KEY]);
	});
});

describe("a decryption failure", SLOW, () => {
	it("names the key file when that holds a different key, and leaves it alone", () => {
		writeKeyFile(KEY_A);
		const encrypted = encryptPrivateKey(WALLET_KEY);
		writeKeyFile(KEY_B);

		expect(() => decryptPrivateKey(encrypted)).toThrow(
			expect.objectContaining({
				code: ErrorCode.DECRYPTION_FAILED,
				message: expect.stringContaining(
					`${KEY_FILE} is not the key it was encrypted with`
				),
			})
		);
		expect(readFileSync(KEY_FILE, "utf-8")).toBe(KEY_B);
	});

	it.each([
		["another passphrase", STORED.stretched, "another passphrase"],
		["another hex key", STORED.hex, KEY_B],
		["a hex key where it was a passphrase", STORED.stretched, HEX_SECRET],
		["a passphrase where it was a hex key", STORED.hex, PASSPHRASE],
	])("names FIBX_SESSION_SECRET when that is %s", (_what, stored, secret) => {
		useSecret(secret);

		expect(() => decryptPrivateKey(stored)).toThrow(
			expect.objectContaining({
				code: ErrorCode.DECRYPTION_FAILED,
				message: expect.stringContaining("FIBX_SESSION_SECRET is not the key"),
			})
		);
	});

	// Imported with the secret set, run once without it: the key file never
	// existed, so there is nothing to decrypt with, and making one now would
	// only hide that.
	it.each([
		["a passphrase", STORED.stretched, "encrypted with FIBX_SESSION_SECRET, which is not set"],
		["a hex key", STORED.hex, "FIBX_SESSION_SECRET is not set"],
	])("says that FIBX_SESSION_SECRET is missing when it was %s", (_what, stored, reason) => {
		expect(() => decryptPrivateKey(stored)).toThrow(
			expect.objectContaining({
				code: ErrorCode.DECRYPTION_FAILED,
				message: expect.stringContaining(reason),
			})
		);
		expect(existsSync(KEY_FILE)).toBe(false);
	});

	// There may never have been one, and it opens nothing that was stored this way.
	it("does not send anybody looking for a key file when it was a passphrase", () => {
		expect(() => decryptPrivateKey(STORED.stretched)).toThrow(
			expect.objectContaining({ message: expect.not.stringContaining("key file") })
		);
	});

	// The key file is still there and still right; only the secret is in the way.
	it("says to unset FIBX_SESSION_SECRET when that was set after a key-file import", () => {
		const encrypted = encryptPrivateKey(WALLET_KEY);
		useSecret(PASSPHRASE);

		expect(() => decryptPrivateKey(encrypted)).toThrow(/imported without one, unset it/);
	});
});
