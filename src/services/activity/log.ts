import { appendFileSync, chmodSync, mkdirSync, truncateSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { paths } from "../../lib/config.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { errnoOf, readPrivateFile } from "../../lib/files.js";

/**
 * Every transaction this machine signed, one JSON object per line.
 *
 * Two readers: `fibx history`, because an unattended wallet owes its owner an
 * account of what it did, and the policy's 24-hour limits, which are only as
 * good as this record. An entry is written before the signature leaves, so a
 * crash loses the hash rather than the spend. What is learned later (the hash a
 * wallet returned, a rejection) is appended with the same id, never edited in:
 * an append cannot damage the lines before it.
 */
export function activityPath(): string {
	return join(paths.config, "activity.jsonl");
}

const entrySchema = z.object({
	id: z.string(),
	at: z.iso.datetime(),
	chain: z.string(),
	from: z.string().optional(),
	to: z.string().optional(),
	/** What decode.ts read the transaction as: "send", "swap", "approve"… */
	kind: z.string(),
	/** "native" or a token address, with the amount in base units. */
	asset: z.string().optional(),
	amount: z.string().regex(/^\d+$/).optional(),
	/** Who received it, where that is not the wallet itself. */
	recipient: z.string().optional(),
	/** True when the amount left the wallet and counts towards a 24-hour limit. */
	spends: z.boolean(),
	/** Absent over WalletConnect, where the wallet picks it. */
	nonce: z.number().int().optional(),
	hash: z.string().optional(),
	/** The network has it. Absent where that is not known, and over WalletConnect. */
	sent: z.literal(true).optional(),
});
// Strict, or an entry with one bad field would pass for an update of nothing,
// and what it spent would go uncounted.
const updateSchema = z.strictObject({
	id: z.string(),
	hash: z.string().optional(),
	sent: z.literal(true).optional(),
	/** Rejected before anything was signed: it spent nothing. */
	void: z.literal(true).optional(),
});

export type Activity = z.infer<typeof entrySchema>;
export type ActivityUpdate = { hash: string } | { sent: true } | { void: true };

function append(line: object): void {
	const path = activityPath();
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	appendFileSync(path, JSON.stringify(line) + "\n", { encoding: "utf-8", mode: 0o600 });
	chmodSync(path, 0o600);
}

/** Under the lock on the file, which is what makes it safe to drop half a line. */
export function recordActivity(entry: Omit<Activity, "id" | "at">, now: Date): string {
	const path = activityPath();
	const raw = read(path);
	const whole = wholeLines(raw);
	if (whole.length < raw.length) truncateSync(path, Buffer.byteLength(whole));

	const id = randomUUID();
	append({ id, at: now.toISOString(), ...entry });
	return id;
}

export function updateActivity(id: string, update: ActivityUpdate): void {
	append({ id, ...update });
}

function read(path: string): string {
	try {
		return readPrivateFile(path);
	} catch (error) {
		if (errnoOf(error) === "ENOENT") return "";
		throw error;
	}
}

/**
 * Without what comes after the last line break: a crash or a full disk in the
 * middle of an append. Nothing was signed for it, because the line comes first.
 */
const wholeLines = (raw: string) => raw.slice(0, raw.lastIndexOf("\n") + 1);

/**
 * The entries, oldest first, without the voided ones.
 *
 * Throws on a line it cannot read rather than skipping it: the caller may be
 * about to decide that a limit has room left.
 */
export function readActivity(): Activity[] {
	try {
		return parse(wholeLines(read(activityPath())));
	} catch (error) {
		throw new FibxError(
			ErrorCode.VALIDATION_ERROR,
			`The record of past transactions at ${activityPath()} cannot be read. Move the file aside to start a new one.`,
			undefined,
			{ cause: error }
		);
	}
}

function parse(raw: string): Activity[] {
	const entries = new Map<string, Activity>();
	for (const line of raw.split("\n")) {
		if (line === "") continue;
		const parsed: unknown = JSON.parse(line);
		const entry = entrySchema.safeParse(parsed);
		if (entry.success) {
			entries.set(entry.data.id, entry.data);
			continue;
		}
		const update = updateSchema.parse(parsed);
		const known = entries.get(update.id);
		if (!known) continue;
		if (update.void) entries.delete(update.id);
		if (update.hash) known.hash = update.hash;
		if (update.sent) known.sent = true;
	}
	return [...entries.values()];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** A transaction that is about to be signed, and what it takes. */
export interface Spending {
	chain: string;
	asset: string;
	amount: bigint;
	from?: string;
	nonce?: number;
}

/**
 * What can have left this machine's wallets in the 24 hours before `now`, in base
 * units, on top of what `next` takes.
 *
 * Of several transactions with one nonce only one can ever land, whoever holds
 * them. So of a payment that a node refused and that is signed again, only the
 * larger one counts: both did, and one refusal used up the day.
 */
export function spentInLastDay(entries: readonly Activity[], next: Spending, now: Date): bigint {
	const since = now.getTime() - DAY_MS;
	const largest = new Map<string, bigint>();
	const count = (
		id: string,
		{ from, nonce }: Pick<Activity, "from" | "nonce">,
		units: bigint
	) => {
		const slot = from && nonce !== undefined ? `${from.toLowerCase()} ${nonce}` : id;
		const before = largest.get(slot) ?? 0n;
		if (units >= before) largest.set(slot, units);
	};

	for (const entry of entries) {
		const isLikeNext =
			entry.spends &&
			entry.chain === next.chain &&
			entry.asset?.toLowerCase() === next.asset.toLowerCase();
		if (isLikeNext && Date.parse(entry.at) > since) {
			count(entry.id, entry, BigInt(entry.amount ?? 0));
		}
	}
	count("next", next, next.amount);
	return [...largest.values()].reduce((sum, units) => sum + units, 0n) - next.amount;
}
