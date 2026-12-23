import { isDeepStrictEqual } from "node:util";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { getChainConfig } from "../chain/constants.js";
import { resolveVerifiedToken } from "../fibrous/tokens.js";
import { applyRule, loosens, parseRule, removeRule } from "./rules.js";
import { loadPolicy, updatePolicy } from "./store.js";
import type { Policy } from "./types.js";

/** Called before a change that lets more be signed than now. Throws to stop it. */
export type Permission = (before: Policy, after: Policy) => Promise<void>;

/** Sets one rule. `permission` is asked for a loosening one; a terminal needs none. */
export async function setRule(
	rule: string,
	value: string,
	permission?: Permission
): Promise<Policy> {
	const parsed = parseRule(rule);
	// Looked up here because the policy itself makes no requests. A cap keeps the
	// decimals it is set with, so wrong ones would loosen it for good.
	const token =
		"token" in parsed
			? await resolveVerifiedToken(parsed.token, getChainConfig(parsed.chain))
			: undefined;
	const next = await change((policy) => applyRule(policy, rule, value, token), permission);
	return next ?? {};
}

/** Removes one rule. Null when it was not set. */
export async function clearRule(rule: string, permission?: Permission): Promise<Policy | null> {
	return change((policy) => removeRule(policy, rule), permission);
}

async function change(
	edit: (policy: Policy) => Policy | null,
	permission: Permission | undefined
): Promise<Policy | null> {
	/** What the file said when somebody agreed to loosen it. */
	let agreedFor: Policy | undefined;
	const before = loadPolicy();
	if (permission && before !== "unreadable") {
		const policy = before ?? {};
		const next = edit(policy);
		if (next && loosens(policy, next)) {
			// Asked before the file is locked: an answer can take minutes.
			await permission(policy, next);
			agreedFor = policy;
		}
	}
	return updatePolicy((current) => {
		const next = edit(current);
		// In those minutes the file may have changed. A yes was to loosening the
		// policy in the question, not one that has been tightened since.
		const isAgreed = !permission || isDeepStrictEqual(current, agreedFor);
		if (next && !isAgreed && loosens(current, next)) {
			throw new FibxError(
				ErrorCode.CONFIRMATION_REQUIRED,
				"The policy was changed at the same moment. Read it again before changing it."
			);
		}
		return next;
	});
}
