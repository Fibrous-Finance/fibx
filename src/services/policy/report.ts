import { readActivity, spentInLastDay, type Activity } from "../activity/log.js";
import { describeRules, isEmptyPolicy, type RuleLine } from "./rules.js";
import { loadPolicy, policyPath } from "./store.js";
import type { Policy } from "./types.js";

export const POLICY_REMOVED =
	"Signing policy removed — nothing limits how much this wallet sends now, or to whom.";

export type PolicyReport =
	| { state: "active"; rules: Policy; lines: RuleLine[]; path: string }
	| { state: "absent"; path: string; message: string }
	| { state: "unreadable"; path: string; message: string };

/**
 * The signing policy as it stands, for a person or a model to read.
 *
 * The three states are the point. "unreadable" means a file is there and
 * cannot be trusted, which refuses every transaction — reporting it as
 * "absent" would tell the caller that nothing is blocking them when in fact
 * everything is.
 */
export function readPolicyReport(): PolicyReport {
	const policy = loadPolicy();
	const path = policyPath();
	if (policy === "unreadable") {
		return {
			state: "unreadable",
			path,
			message:
				"The policy file cannot be read, so nothing will be signed until it is fixed or removed.",
		};
	}
	if (!policy || isEmptyPolicy(policy)) {
		return {
			state: "absent",
			path,
			message:
				"No signing policy is set — nothing limits how much this wallet sends, or to whom.",
		};
	}

	let entries: Activity[] | null;
	try {
		entries = readActivity();
	} catch {
		// Signing will refuse and say why. The rules themselves are readable.
		entries = null;
	}
	const now = new Date();
	const lines = describeRules(
		policy,
		entries
			? (chain, asset) => spentInLastDay(entries, { chain, asset, amount: 0n }, now)
			: undefined
	);
	return { state: "active", rules: policy, lines, path };
}
