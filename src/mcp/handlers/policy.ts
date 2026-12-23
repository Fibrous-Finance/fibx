import { CHAIN_NAMES, SUPPORTED_CHAINS } from "../../services/chain/constants.js";
import { clearRule, setRule } from "../../services/policy/edit.js";
import { readPolicyReport } from "../../services/policy/report.js";
import { describeRules, isEmptyPolicy } from "../../services/policy/rules.js";
import { clearPolicy, loadPolicy } from "../../services/policy/store.js";
import type { Policy } from "../../services/policy/types.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import type { Consent } from "../consent.js";

export async function handleGetPolicy() {
	return readPolicyReport();
}

/** The rules as stored, and the lines a person or a card reads. */
const describe = (policy: Policy) => ({ rules: policy, lines: describeRules(policy) });

/** Without a rule about fees the built-in limit holds, so that is what one replaces. */
const BUILT_IN_FEES = Object.fromEntries(
	CHAIN_NAMES.map((name) => [name, SUPPORTED_CHAINS[name].maxFee])
);

function inWords(policy: Policy): string[] {
	const { maxFee, ...rest } = policy;
	return describeRules({ ...rest, maxFee: { ...BUILT_IN_FEES, ...maxFee } }).map(
		({ rule, values }) => `${rule} ${values.join(", ")}`.replace(/\s+/g, " ")
	);
}

/**
 * What a person agrees to when a model wants a looser policy: the rules that
 * change, whole, as the policy itself lists them.
 *
 * None of it is text the model wrote, which could carry instructions, and
 * nothing is cut short, which could hide an address at the end of a list.
 */
function loosening(before: Policy, after: Policy): string {
	const [now, then] = [inWords(before), inWords(after)];
	const from = now.filter((line) => !then.includes(line)).join("; ") || "no such limit";
	const to = then.filter((line) => !now.includes(line)).join("; ") || "no such limit";
	return (
		`Loosen your FibX signing policy? Now: ${from}. Then: ${to}. ` +
		"FibX would then sign transactions it refuses now."
	);
}

/** A model wrote these, and they end up in a command the user may paste into a shell. */
const argument = (text: string, name: string) => (/^[\w.,:+₮-]+$/.test(text) ? text : `<${name}>`);

export async function handleSetPolicyRule(
	{ rule, value }: { rule: string; value: string },
	consent: Consent
) {
	const next = await setRule(rule, value, (before, after) =>
		consent(
			loosening(before, after),
			`fibx policy set ${argument(rule, "rule")} ${argument(value, "value")}`
		)
	);
	return { ok: true, rule, value, ...describe(next) };
}

export async function handleClearPolicyRule(
	{ rule, all }: { rule?: string; all?: true },
	consent: Consent
) {
	// Removing everything takes an explicit, recognisable call. Naming what to
	// pass beats picking a default for someone who gave neither or both.
	if ((rule === undefined) === (all === undefined)) {
		throw new FibxError(
			ErrorCode.VALIDATION_ERROR,
			"Pass either `rule` to remove one rule, or `all: true` to remove the whole policy."
		);
	}

	if (rule !== undefined) {
		const next = await clearRule(rule, (before, after) =>
			consent(loosening(before, after), `fibx policy clear ${argument(rule, "rule")}`)
		);
		return next
			? { ok: true, changed: true, rule, ...describe(next) }
			: { ok: true, changed: false, message: `${rule} was not set.` };
	}

	const policy = loadPolicy();
	if (policy === null) return { ok: true, changed: false, message: "No signing policy is set." };
	// Unreadable refuses everything, so removing it is the widest loosening of all.
	if (policy === "unreadable" || !isEmptyPolicy(policy)) {
		await consent(
			"Remove your whole FibX signing policy? Nothing would limit what this wallet signs.",
			"fibx policy clear"
		);
	}
	clearPolicy();
	return {
		ok: true,
		changed: true,
		message: "Signing policy removed — nothing limits signing now.",
	};
}
