import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	renameSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanUp } from "../../lib/cleanup.js";
import { paths, WC_STORAGE_FILE } from "../../lib/config.js";
import { withFileLock } from "../../lib/files.js";
import { FakeRelay, type RelayOptions } from "../../testing/relay.js";
import { importTestKey, resetMachine, WALLET } from "../../testing/wallet.js";
import { createPairing, getActiveSession } from "../walletconnect/connect.js";
import { replaceSession } from "./replace.js";
import { loadSession, requireSession, saveSession, sessionPath, type Session } from "./session.js";

vi.mock("@walletconnect/sign-client", () => ({
	default: { init: (options: RelayOptions) => relay.init(options) },
}));

let relay: FakeRelay;

beforeEach(async () => {
	await cleanUp();
	resetMachine();
	relay = new FakeRelay();
});

const PAIRING_KEYS = join(paths.config, WC_STORAGE_FILE);
const createdAt = "2026-12-01T00:00:00.000Z";
const PRIVY: Session = { walletAddress: WALLET, createdAt, type: "privy", userJwt: "a.b.c" };

/** A wallet that has approved, as pairWallet makes a session of it. */
async function paired(): Promise<Session> {
	const { topic } = await (await createPairing()).approval();
	return { walletAddress: WALLET, createdAt, type: "walletconnect", wcTopic: topic };
}

/** What the next process finds: whether the session it reads can still sign. */
async function stillConnected(): Promise<string> {
	await cleanUp();
	return (await getActiveSession(requireSession().wcTopic!)).topic;
}

/**
 * Overwriting session.json is not enough: the wallet goes on listing FibX as an
 * active connection, and the keys to that stay on disk.
 */
describe("a WalletConnect session", () => {
	it.each([
		["by another kind", PRIVY],
		["by none", null],
	])("that is replaced %s ends in the wallet, and its keys go", async (_what, next) => {
		await replaceSession(await paired());

		await replaceSession(next);

		expect(loadSession()).toEqual(next);
		expect(relay.ended).toEqual(["topic-1"]);
		expect(existsSync(PAIRING_KEYS)).toBe(false);
	});

	// Its keys are in the same store as those of the one that ends.
	it("that replaces another can sign, in the next process too", async () => {
		await replaceSession(await paired());

		await replaceSession(await paired());

		expect(relay.ended).toEqual(["topic-1"]);
		await expect(stillConnected()).resolves.toBe("topic-2");
	});

	// The user has moved on, and a relay that is down is no reason not to.
	it("goes from here even when the wallet cannot be told", async () => {
		await replaceSession(await paired());
		relay.reachable = false;

		await replaceSession(null);

		expect(loadSession()).toBeNull();
		expect(existsSync(PAIRING_KEYS)).toBe(false);
	});

	/**
	 * It used to be ended first. On a full disk or a read-only directory the wallet
	 * was gone then, and nothing had taken its place. Root writes regardless.
	 */
	it.skipIf(process.getuid?.() === 0).each([
		["replaced", PRIVY],
		["cleared", null],
	])("still works when it could not be %s", async (_what, next) => {
		await replaceSession(await paired());
		chmodSync(paths.config, 0o500);
		try {
			await expect(replaceSession(next)).rejects.toMatchObject({ code: "EACCES" });
		} finally {
			chmodSync(paths.config, 0o700);
		}

		expect(relay.ended).toEqual([]);
		await expect(stillConnected()).resolves.toBe("topic-1");
	});
});

describe("keys that no session uses", () => {
	it.each([
		[
			"a session file that is damaged",
			() => writeFileSync(join(paths.config, "session.json"), "{"),
		],
		// Ctrl+C at the QR code, and signed in some other way since.
		["a pairing nobody finished", () => saveSession(PRIVY)],
	])("go with a logout, left behind by %s", async (_what, leave) => {
		await paired();
		leave();

		await replaceSession(null);

		expect(existsSync(PAIRING_KEYS)).toBe(false);
	});
});

/** People keep their config in a dotfiles repository. Only the link used to go. */
describe("files that are kept elsewhere, behind a link", () => {
	it("are gone from there too after a logout", async () => {
		await replaceSession(await paired());
		await cleanUp();
		const dotfiles = join(paths.config, "dotfiles");
		mkdirSync(dotfiles);
		for (const name of ["session.json", WC_STORAGE_FILE]) {
			renameSync(join(paths.config, name), join(dotfiles, name));
			symlinkSync(join(dotfiles, name), join(paths.config, name));
		}

		await replaceSession(null);

		expect(readdirSync(dotfiles)).toEqual([]);
		expect(readdirSync(paths.config)).toEqual(["dotfiles"]);
	});
});

/** FibX may hold the only copy, so somebody has to have said that it may go. */
describe("an imported key", () => {
	const refusal = {
		code: "CONFIRMATION_REQUIRED",
		message: expect.stringContaining(`the private key of ${WALLET}`),
		details: { changed: true },
	};

	it.each([
		["for another session", PRIVY],
		["for none", null],
	])("stays when nobody was asked about it, %s", async (_what, next) => {
		importTestKey();

		await expect(replaceSession(next, null)).rejects.toMatchObject(refusal);

		expect(loadSession()?.type).toBe("private-key");
	});

	// Another process imports it, and this one has to wait until it is done.
	it("stays when it arrives while the session is about to be replaced", async () => {
		let attempt: Promise<void> | undefined;
		await withFileLock(sessionPath(), () => {
			attempt = replaceSession(PRIVY);
			importTestKey();
		});

		await expect(attempt).rejects.toMatchObject(refusal);
		expect(loadSession()?.type).toBe("private-key");
	});
});

describe("any other session", () => {
	it.each([
		["an imported key", () => importTestKey()],
		["Privy", () => saveSession(PRIVY)],
		["none", () => {}],
	])("is replaced without a connection to the relay: %s", async (_what, signIn) => {
		signIn();

		await replaceSession(PRIVY);

		expect(loadSession()).toEqual(PRIVY);
		expect(relay.started).toBe(0);
	});
});
