import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import { linkSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { paths } from "../../lib/config.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { errnoOf, readPrivateFile } from "../../lib/files.js";

const ALGO = "aes-256-gcm";
const IV_LEN = 12; // NIST SP 800-38D optimal for AES-GCM
const TAG_LEN = 16;
const HEX_KEY = /^[0-9a-f]{64}$/i;

const KEY_FILE = join(paths.config, "encryption-key");

/**
 * The one error for "the imported key is there but cannot be used".
 *
 * It must never be swallowed or replaced by a fresh key: the key file is the
 * only thing that can decrypt session.json's private key, so a silent new key
 * turns a recoverable situation (restore the file, set the secret again) into
 * a lost one. Nothing is deleted on this path.
 *
 * `underSecret` is for a key that the key file has nothing to do with.
 */
function undecryptable(
	reason: string,
	{ underSecret = false, cause }: { underSecret?: boolean; cause?: unknown } = {}
): FibxError {
	const wayOut = underSecret
		? "Set FIBX_SESSION_SECRET to the secret the key was imported with, or import the key again with `fibx auth import`."
		: `Restore the key file at ${KEY_FILE}, or set FIBX_SESSION_SECRET to the secret ` +
			"the key was imported with — or import the key again with `fibx auth import` " +
			"(if the key file is damaged, move it aside first).";
	return new FibxError(
		ErrorCode.DECRYPTION_FAILED,
		`The stored private key cannot be decrypted: ${reason} Nothing was deleted. ${wayOut}`,
		underSecret ? undefined : { keyFile: KEY_FILE },
		{ cause }
	);
}

function readKeyFile(): Buffer | null {
	let raw: string;
	try {
		raw = readPrivateFile(KEY_FILE);
	} catch (error) {
		if (errnoOf(error) === "ENOENT") return null;
		throw undecryptable(`the key file at ${KEY_FILE} could not be read.`, { cause: error });
	}

	const hex = raw.trim();
	if (!HEX_KEY.test(hex)) {
		throw undecryptable(`the key file at ${KEY_FILE} does not hold a key (64 hex characters).`);
	}
	return Buffer.from(hex, "hex");
}

/**
 * Creates the key file only if it does not exist, without ever replacing one.
 *
 * The key is written to a private temporary file and hard-linked into place:
 * link() fails if the target exists and never exposes a half-written file,
 * which neither a plain write (truncates) nor rename() (replaces) can promise.
 * A filesystem without hard links (exFAT, some SMB mounts) falls back to an
 * exclusive create of the final path — still never a replacement, at the cost
 * of a window in which a crash could leave the file short, which readKeyFile
 * then reports instead of trusting. Losing the race to another process is
 * fine either way: its key is the one to use.
 */
function createKeyFile(): Buffer {
	const key = randomBytes(32);
	const hex = key.toString("hex");
	mkdirSync(dirname(KEY_FILE), { recursive: true, mode: 0o700 });

	const tmp = `${KEY_FILE}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		writeFileSync(tmp, hex, { encoding: "utf-8", mode: 0o600, flag: "wx" });
		try {
			linkSync(tmp, KEY_FILE);
		} catch (error) {
			if (errnoOf(error) === "EEXIST") throw error;
			writeFileSync(KEY_FILE, hex, { encoding: "utf-8", mode: 0o600, flag: "wx" });
		}
		return key;
	} catch (error) {
		if (errnoOf(error) !== "EEXIST") throw error;
		const existing = readKeyFile();
		if (!existing) throw error;
		return existing;
	} finally {
		rmSync(tmp, { force: true });
	}
}

/**
 * The machine-local encryption key, from FIBX_SESSION_SECRET if set, else from
 * the key file in the OS config directory (e.g. ~/.config/fibx-nodejs/ on
 * Linux, ~/Library/Preferences/fibx-nodejs/ on macOS).
 *
 * Only encryption may create the key file. Decrypting with a key that did not
 * exist when the ciphertext was made can only fail, so a missing file on that
 * path is reported rather than filled in.
 */
function machineKey({ create }: { create: boolean }): Buffer {
	const existing = readKeyFile();
	if (existing) return existing;
	if (create) return createKeyFile();

	throw undecryptable(`there is no key file at ${KEY_FILE} and FIBX_SESSION_SECRET is not set.`);
}

const PASSPHRASE_PREFIX = "scrypt1:";
const SALT_LEN = 16;
const derived = new Map<string, Buffer>();

/**
 * A secret that is not a key already is a passphrase, and people choose weak
 * ones: the cost (128 MB, a third of a second) is what stands between a copied
 * session.json and a dictionary. Kept for the process, which an MCP server
 * would otherwise pay for on every transaction.
 */
function keyFromPassphrase(passphrase: string, salt: Buffer): Buffer {
	const id = `${salt.toString("hex")}:${passphrase}`;
	let key = derived.get(id);
	if (!key) {
		key = scryptSync(passphrase, salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 2 ** 28 });
		derived.set(id, key);
	}
	return key;
}

/** The secret from the environment, and whether it is a passphrase rather than a key. */
function envSecret(): { secret: string; isPassphrase: boolean } | null {
	const secret = process.env.FIBX_SESSION_SECRET;
	return secret ? { secret, isPassphrase: !HEX_KEY.test(secret) } : null;
}

/** True for a key encrypted under a passphrase before it was stretched with scrypt. */
export function isOutdatedCiphertext(ciphertext: string): boolean {
	return envSecret()?.isPassphrase === true && !ciphertext.startsWith(PASSPHRASE_PREFIX);
}

/** Encrypt plaintext → hex string (iv + tag + ciphertext), after its salt for a passphrase. */
export function encryptPrivateKey(privateKey: string): string {
	const env = envSecret();
	if (env?.isPassphrase) {
		const salt = randomBytes(SALT_LEN);
		return `${PASSPHRASE_PREFIX}${salt.toString("hex")}:${seal(privateKey, keyFromPassphrase(env.secret, salt))}`;
	}
	return seal(privateKey, env ? Buffer.from(env.secret, "hex") : machineKey({ create: true }));
}

/** Decrypt what encryptPrivateKey returned → plaintext */
export function decryptPrivateKey(ciphertext: string): string {
	const env = envSecret();
	if (ciphertext.startsWith(PASSPHRASE_PREFIX)) {
		const [salt = "", body = ""] = ciphertext.slice(PASSPHRASE_PREFIX.length).split(":");
		if (!env) {
			throw undecryptable("it was encrypted with FIBX_SESSION_SECRET, which is not set.", {
				underSecret: true,
			});
		}
		return open(body, keyFromPassphrase(env.secret, Buffer.from(salt, "hex")));
	}
	if (!env) return open(ciphertext, machineKey({ create: false }));
	return open(
		ciphertext,
		env.isPassphrase
			? createHash("sha256").update(env.secret).digest()
			: Buffer.from(env.secret, "hex")
	);
}

function seal(plaintext: string, key: Buffer): string {
	const iv = randomBytes(IV_LEN);
	const cipher = createCipheriv(ALGO, key, iv, { authTagLength: TAG_LEN });
	const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
	return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("hex");
}

function open(hex: string, key: Buffer): string {
	const buf = Buffer.from(hex, "hex");
	const iv = buf.subarray(0, IV_LEN);
	const tag = buf.subarray(IV_LEN, IV_LEN + TAG_LEN);
	const ciphertext = buf.subarray(IV_LEN + TAG_LEN);

	try {
		const decipher = createDecipheriv(ALGO, key, iv, { authTagLength: TAG_LEN });
		decipher.setAuthTag(tag);
		return decipher.update(ciphertext).toString("utf8") + decipher.final("utf8");
	} catch (error) {
		// GCM authenticates: a wrong key fails here rather than producing garbage.
		const underSecret = envSecret() !== null;
		throw undecryptable(
			underSecret
				? "FIBX_SESSION_SECRET is not the key it was encrypted with. If the key was imported without one, unset it."
				: `the key file at ${KEY_FILE} is not the key it was encrypted with.`,
			{ underSecret, cause: error }
		);
	}
}
