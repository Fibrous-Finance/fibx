import { join } from "node:path";
import { z } from "zod";
import { paths } from "../../lib/config.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import {
	errnoOf,
	readPrivateFile,
	removePrivateFile,
	withFileLock,
	writePrivateFile,
} from "../../lib/files.js";
import { walletConnectStore } from "../walletconnect/storage.js";
import { decryptPrivateKey, encryptPrivateKey, isOutdatedCiphertext } from "./crypto.js";

const sessionSchema = z.object({
	userId: z.string().optional(),
	walletId: z.string().optional(), // Optional for private-key auth
	walletAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
	userJwt: z.string().optional(),
	createdAt: z.string(),
	type: z.enum(["privy", "private-key", "walletconnect"]).default("privy"),
	privateKey: z.string().optional(), // Legacy: plaintext (auto-migrated)
	encryptedPrivateKey: z.string().optional(), // New: AES-256-GCM encrypted
	// WalletConnect session topic. The pairing material itself lives in the
	// SignClient store; this is the handle that reconnects to it.
	wcTopic: z.string().optional(),
});

export type Session = z.infer<typeof sessionSchema>;

/**
 * One wording for "you have no wallet yet", used everywhere that discovers it.
 *
 * It has to name both `auth setup` and the three commands it routes to,
 * because it is read on two surfaces with opposite constraints. On a terminal
 * `auth setup` is the right answer — it asks which path you want instead of
 * assuming Privy. Over MCP it is the wrong one: `auth setup` refuses without a
 * TTY by design, so an agent following that advice is guaranteed to fail, and
 * needs a command it can actually relay.
 */
const AUTH_HINT =
	"Run `fibx auth setup` to choose a signing path, or `fibx auth connect` / `fibx auth login <email>` / `fibx auth import` directly.";

/** Locked while the session is replaced, and while its key is encrypted again. */
export function sessionPath(): string {
	return join(paths.config, "session.json");
}

/**
 * Private to its owner and replaced in one step: session.json can hold the only
 * copy of an imported key, and a live Privy JWT that acts as the wallet.
 */
function writeSessionFile(session: Session): void {
	writePrivateFile(sessionPath(), JSON.stringify(session, null, 2));
}

function readSessionFile(): Session | null {
	const path = sessionPath();
	try {
		return sessionSchema.parse(JSON.parse(readPrivateFile(path)));
	} catch (error) {
		if (errnoOf(error) === "ENOENT") return null;
		throw unreadableSession(path, error);
	}
}

/**
 * The session with its key encrypted the way a new one is, for a file that an
 * older version wrote. The file follows in the background, and only if it still
 * holds what was read: stretching a passphrase takes a third of a second, and a
 * key imported beside this process, or a logout, would be undone.
 */
function reencrypted(session: Session, privateKey: string): Session {
	let next: Session;
	try {
		next = { ...session, encryptedPrivateKey: encryptPrivateKey(privateKey) };
	} catch {
		// Nowhere to keep the key to it, such as a read-only disk.
		return session;
	}
	delete next.privateKey;

	void withFileLock(sessionPath(), () => {
		const now = readSessionFile();
		const unchanged =
			now?.encryptedPrivateKey === session.encryptedPrivateKey &&
			now?.privateKey === session.privateKey;
		if (unchanged) writeSessionFile(next);
	}).catch(() => {
		// Readable as it is; the next run tries again.
	});
	return next;
}

/**
 * The session on this machine, or null when there is none.
 *
 * A file that is there but cannot be read is an error, not an absence: "not
 * authenticated" would send someone to log in again, over the file that may
 * hold their only copy of an imported key.
 */
export function loadSession(): Session | null {
	const session = readSessionFile();
	if (!session?.privateKey || session.encryptedPrivateKey) return session;
	return reencrypted(session, session.privateKey);
}

function unreadableSession(path: string, cause: unknown): FibxError {
	return new FibxError(
		ErrorCode.WALLET_ERROR,
		`The session file at ${path} cannot be read. If it held an imported key, keep a copy of it, ` +
			"then sign in again to replace it.",
		{ path },
		{ cause }
	);
}

/**
 * What goes for good with a session, in words, or null when signing in again
 * brings all of it back.
 */
export function lossOf({
	type,
	walletAddress,
}: Pick<Session, "type" | "walletAddress">): string | null {
	return type === "private-key"
		? `the private key of ${walletAddress}, which was imported on this machine`
		: null;
}

/** The same for the session on this machine. */
export function lostWithSession(): string | null {
	try {
		const session = loadSession();
		return session && lossOf(session);
	} catch {
		return "a session file that FibX cannot read and that may hold an imported private key";
	}
}

/** True for a file that cannot be read, too: it might hold one. */
export function holdsImportedKey(): boolean {
	return lostWithSession() !== null;
}

/** The session, for reading: an expired one still has an address to look up. */
export function readableSession(): Session {
	const session = loadSession();
	if (session) return session;
	throw new FibxError(ErrorCode.NOT_AUTHENTICATED, `Not authenticated. ${AUTH_HINT}`);
}

/** The session, for signing. */
export function requireSession(): Session {
	const session = readableSession();
	if (isSessionExpired(session)) {
		throw new FibxError(
			ErrorCode.SESSION_EXPIRED,
			session.type === "walletconnect"
				? "The wallet is no longer connected. Run `fibx auth connect` to pair it again."
				: "Session expired. Run `fibx auth login <email>` to sign in again."
		);
	}

	return session;
}

/**
 * Get the decrypted private key from session.
 * Handles both legacy plaintext and new encrypted formats.
 *
 * A decryption failure propagates as DECRYPTION_FAILED. It used to return
 * null, and the wallet-client path then fell through to the Privy branch — so
 * a user whose key file was damaged was told to log in by email.
 */
export function getPrivateKey(session: Session): string | null {
	const { encryptedPrivateKey } = session;
	if (!encryptedPrivateKey) return session.privateKey ?? null;

	const key = decryptPrivateKey(encryptedPrivateKey);
	if (isOutdatedCiphertext(encryptedPrivateKey)) reencrypted(session, key);
	return key;
}

const jwtPayload = z.object({ exp: z.number().optional() });

/** Ahead of the real expiry, so a token does not lapse between the check and its use. */
const EXPIRY_BUFFER_SECONDS = 300;

/**
 * Whether it takes signing in again to use the wallet: a Privy session's token has
 * run out, or a WalletConnect pairing is over. The token is read, not verified: the
 * server checks its signature, this only spares the user a round trip to be told no.
 */
export function isSessionExpired({ type, userJwt, wcTopic }: Session): boolean {
	if (type === "walletconnect") return !walletConnectStore().hasSession(wcTopic);

	const payload = userJwt?.split(".")[1];
	if (!payload) return false;
	try {
		const { exp } = jwtPayload.parse(JSON.parse(Buffer.from(payload, "base64url").toString()));
		return exp !== undefined && Date.now() >= (exp - EXPIRY_BUFFER_SECONDS) * 1000;
	} catch {
		return false;
	}
}

export function saveSession(session: Session): void {
	// Clone to avoid mutating the caller's object
	const toSave = { ...session };

	// Encrypt private key before saving
	if (toSave.type === "private-key" && toSave.privateKey && !toSave.encryptedPrivateKey) {
		toSave.encryptedPrivateKey = encryptPrivateKey(toSave.privateKey);
		delete toSave.privateKey;
	}

	sessionSchema.parse(toSave);
	writeSessionFile(toSave);
}

export function clearSession(): void {
	removePrivateFile(sessionPath());
}
