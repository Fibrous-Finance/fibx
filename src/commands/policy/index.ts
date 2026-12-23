import chalk from "chalk";
import { clearRule, setRule } from "../../services/policy/edit.js";
import { readPolicyReport, type PolicyReport } from "../../services/policy/report.js";
import { clearPolicy } from "../../services/policy/store.js";
import { applyRule, parseRule, type RuleLine, type TokenRef } from "../../services/policy/rules.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { outputError, outputResult, success, warn, type GlobalOptions } from "../../lib/format.js";

type JsonOption = Pick<GlobalOptions, "json">;

function table(lines: readonly RuleLine[]): string {
	const width = Math.max(...lines.map(({ rule }) => rule.length)) + 2;
	return lines
		.flatMap(({ rule, values, used }) => {
			const [first = "", ...rest] = values;
			const note =
				used === undefined ? "" : chalk.dim(`  (${used} used in the last 24 hours)`);
			return [
				`  ${rule.padEnd(width)}${first}${note}`,
				...rest.map((value) => `  ${" ".repeat(width)}${value}`),
			];
		})
		.join("\n");
}

function printReport(report: PolicyReport): void {
	if (report.state === "active") {
		console.log(`\n${table(report.lines)}\n`);
		return;
	}
	console.log(warn(report.message));
	console.log(
		chalk.gray(
			report.state === "unreadable"
				? `Fix ${report.path}, or remove it with \`fibx policy clear\`.`
				: "On the imported-key path this is the only bound there would be.\n" +
						"Set one with, for example: fibx policy set base.dailyValue 0.05"
		)
	);
}

export function policyShowCommand(opts: JsonOption): void {
	const report = readPolicyReport();
	if (opts.json) outputResult({ ...report }, opts);
	else printReport(report);
}

/** Stands in for a token that has not been looked up yet: any number of decimals fits it. */
const ANY_TOKEN: TokenRef = {
	address: "0x0000000000000000000000000000000000000001",
	symbol: "any",
	decimals: 77,
};

/** Throws, before anything starts, for a rule or a value that cannot be right. */
export async function policySetCommand(
	rule: string,
	value: string,
	opts: JsonOption
): Promise<void> {
	applyRule({}, rule, value, ANY_TOKEN);
	try {
		const rules = await setRule(rule, value);
		if (opts.json) outputResult({ ok: true, rule, value, rules }, opts);
		else console.log(success(`Set ${rule} to ${value}`));
	} catch (error) {
		outputError(error, opts);
	}
}

/** Throws, before anything starts, for a rule FibX does not have. */
export async function policyClearCommand(
	rule: string | undefined,
	opts: JsonOption & { yes?: boolean }
): Promise<void> {
	if (rule !== undefined) parseRule(rule);
	try {
		if (rule === undefined) {
			await clearWholePolicy(opts);
			return;
		}
		// A rule that is not set is not a mistake: a script clearing one to reach
		// a known state has reached it.
		const changed = (await clearRule(rule)) !== null;
		if (opts.json) outputResult({ ok: true, changed, rule }, opts);
		else if (changed) console.log(success(`Removed ${rule}`));
		else console.log(warn(`Nothing to remove: ${rule} is not set.`));
	} catch (error) {
		outputError(error, opts);
	}
}

/**
 * Removes the whole policy. Separate from `clear <rule>` and asked about
 * first, because on the imported-key path this is the only bound that exists,
 * there is no undo, and `clear` is one word away from `clear expiry`.
 *
 * Three paths in, and they must stay three — the last two look alike and are
 * not:
 *
 *   `--yes`              remove now, no prompt. The scripted path, and the only
 *                        way to do this without a terminal.
 *   a terminal           show what is about to go, then ask. Declining leaves
 *                        the file alone and exits 0: the user answered, and a
 *                        "no" is not a failure.
 *   no terminal, no flag refuse and exit 1. Nothing here can answer a prompt,
 *                        and silence is not consent.
 */
async function clearWholePolicy(opts: JsonOption & { yes?: boolean }): Promise<void> {
	const report = readPolicyReport();
	const isSet = report.state !== "absent";
	const changed = isSet && (opts.yes || (await isAgreed(report)));
	// Without a rule in it the file can go unasked: it limits nothing.
	if (changed || !isSet) clearPolicy();

	if (opts.json) outputResult({ ok: true, changed }, opts);
	else if (changed) console.log(success("Signing policy removed — nothing limits signing now."));
	else console.log(warn(isSet ? "Nothing was removed." : report.message));
}

/** Asked on stderr, like everything that is not the result: `--json` promises that stdout parses. */
async function isAgreed(report: PolicyReport): Promise<boolean> {
	// stderr as well: with it redirected, this waits on a question nobody sees.
	if (![process.stdin, process.stdout, process.stderr].every((stream) => stream.isTTY)) {
		throw new FibxError(
			ErrorCode.CONFIRMATION_REQUIRED,
			"Removing the whole signing policy needs confirmation, and there is no terminal to ask in. Re-run with `fibx policy clear --yes` if that is what you meant."
		);
	}
	console.error(
		report.state === "active"
			? `${chalk.gray("\nAbout to remove:")}\n${table(report.lines)}\n`
			: warn(report.message)
	);
	// Prompts are only ever needed on this one branch.
	const { default: confirm } = await import("@inquirer/confirm");
	return confirm(
		{ message: "Remove the whole signing policy?", default: false },
		{ output: process.stderr }
	);
}
