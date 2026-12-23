import type { Hash } from "viem";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { withFileLock } from "../../lib/files.js";
import {
	activityPath,
	readActivity,
	recordActivity,
	spentInLastDay,
	updateActivity,
	type Activity,
	type ActivityUpdate,
} from "../activity/log.js";
import { SUPPORTED_CHAINS } from "../chain/constants.js";
import { describeMovement, outflow } from "./decode.js";
import { evaluate } from "./evaluate.js";
import { loadPolicy, policyPath } from "./store.js";
import type { PolicyTransaction } from "./types.js";

function blocked(rule: string, message: string): FibxError {
	return new FibxError(
		ErrorCode.POLICY_BLOCKED,
		`${message} See all rules with \`fibx policy show\`.`,
		{ rule }
	);
}

/** Throws unless the policy, as it stands now, would let this be signed. */
export function assertAllowed(tx: PolicyTransaction): void {
	check(tx);
}

type DailyRule = "dailyValue" | "dailyToken";

/** The same. Returns the 24-hour rule that counts this transaction, if one does: it has to be recorded then. */
function check(tx: PolicyTransaction): DailyRule | null {
	const policy = loadPolicy();
	if (policy === "unreadable") {
		throw blocked(
			"unreadable",
			`Signing policy at ${policyPath()} cannot be read, so nothing will be signed. ` +
				`Fix the file, or remove it with \`fibx policy clear --yes\`.`
		);
	}

	const now = new Date();
	let countedBy: DailyRule | null = null;
	const refusal = evaluate(tx, policy, now, (asset, amount) => {
		countedBy = asset === "native" ? "dailyValue" : "dailyToken";
		return spentInLastDay(pastActivity(countedBy), { ...tx, asset, amount }, now);
	});
	if (refusal) throw blocked(refusal.rule, refusal.message);
	return countedBy;
}

function pastActivity(rule: DailyRule): Activity[] {
	try {
		return readActivity();
	} catch {
		throw blocked(
			rule,
			`The record of past transactions at ${activityPath()} is damaged, so FibX cannot tell what is left of the 24-hour limit. ` +
				`Move the file aside to start a new one.`
		);
	}
}

/** The log line for a transaction that is about to be signed. */
function entryFor(tx: PolicyTransaction): Omit<Activity, "id" | "at"> {
	const movement = describeMovement(tx, SUPPORTED_CHAINS[tx.chain]);
	const out = outflow(movement);
	const recipient =
		movement.kind === "approve" ? movement.spender : "to" in movement ? movement.to : undefined;
	return {
		chain: tx.chain,
		from: tx.from,
		to: tx.to,
		kind: movement.kind,
		asset: "asset" in movement ? movement.asset : undefined,
		amount: "amount" in movement ? movement.amount.toString() : undefined,
		recipient,
		spends: out !== null,
		nonce: tx.nonce,
	};
}

interface Signing<T> {
	sign: () => Promise<T>;
	hashOf: (signed: T) => Hash;
	/** True when an error from `sign` proves that nothing was signed. */
	provesUnsigned: (error: unknown) => boolean;
	/** Hands it to the network, where that is not part of signing. Returns once it is out. */
	submit?: (signed: T) => Promise<void>;
}

/**
 * The one gate every signature goes through, on all three signing paths.
 *
 * The check and the record happen under one lock, so two transactions racing —
 * in this process, or in the CLI beside a running MCP server — cannot both fit
 * into what is left of a 24-hour limit.
 *
 * Whatever gets signed counts from then on, also when the network turns it down
 * a moment later. Signed bytes stay valid, and that refusal is the word of the
 * one endpoint that now holds them: believed, it could say no to every
 * transaction and broadcast them all.
 *
 * Where no daily limit applies the record is only history, and a config
 * directory that cannot be written to (a read-only container) must not stop
 * signing. Where one does, an unrecorded spend would be an unlimited one, so it
 * does stop it.
 */
export async function signWithinPolicy<T>(
	tx: PolicyTransaction,
	{ sign, hashOf, provesUnsigned, submit }: Signing<T>
): Promise<T> {
	const id = await recordWithinPolicy(tx);
	const note = (update: ActivityUpdate) => {
		if (!id) return;
		try {
			updateActivity(id, update);
		} catch {
			// The disk filled up since. The caller must still learn what became of
			// the transaction: over WalletConnect it is out by now, and an error
			// instead of its hash would have it sent again. Unwritten, it counts.
		}
	};
	let signed: T;
	try {
		signed = await sign();
	} catch (error) {
		if (provesUnsigned(error)) note({ void: true });
		throw error;
	}
	note({ hash: hashOf(signed) });
	if (submit) {
		await submit(signed);
		note({ sent: true });
	}
	return signed;
}

async function recordWithinPolicy(tx: PolicyTransaction): Promise<string | null> {
	try {
		return await withFileLock(activityPath(), () => {
			assertAllowed(tx);
			return recordActivity(entryFor(tx), new Date());
		});
	} catch (error) {
		if (error instanceof FibxError) throw error;
		const rule = check(tx);
		if (rule) {
			throw blocked(
				rule,
				`FibX could not write to ${activityPath()}, and a 24-hour limit cannot be kept without it.`
			);
		}
		return null;
	}
}
