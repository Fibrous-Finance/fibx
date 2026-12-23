import { lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { paths } from "../../lib/config.js";
import { errnoOf, readPrivateFile, withFileLock, writePrivateFile } from "../../lib/files.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { policySchema, type Policy } from "./types.js";

export function policyPath(): string {
	return join(paths.config, "policy.json");
}

/**
 * Reads the policy, distinguishing three states rather than two.
 *
 * `null` means no policy: nothing is restricted, which is how a fresh install
 * behaves. `"unreadable"` means a file is there but cannot be trusted —
 * corrupt, or not matching the schema. Those must not collapse into one value:
 * treating an unreadable policy as an absent one would turn a half-edited limit
 * into no limit at all, which is the one direction a security control must
 * never fail in.
 */
export function loadPolicy(): Policy | null | "unreadable" {
	let raw: string;
	try {
		raw = readPrivateFile(policyPath());
	} catch (error) {
		// Absent means no policy, which permits. Anything else means a file is
		// there and cannot be read — a permission error, a directory where a
		// file should be, a link into a volume that is not mounted — and that
		// must refuse rather than silently lift every limit the user set.
		const isAbsent =
			errnoOf(error) === "ENOENT" && !lstatSync(policyPath(), { throwIfNoEntry: false });
		return isAbsent ? null : "unreadable";
	}

	try {
		return policySchema.parse(JSON.parse(raw));
	} catch {
		return "unreadable";
	}
}

export function savePolicy(policy: Policy): void {
	writePrivateFile(policyPath(), JSON.stringify(policySchema.parse(policy), null, 2));
}

/**
 * Changes the policy as one step, so the CLI and the app editing it at the same
 * moment cannot each write back a copy without the other's rule.
 *
 * `change` returns the new policy, or null to leave the file alone. An
 * unreadable file is refused: writing over it would discard whatever it holds.
 */
export async function updatePolicy(
	change: (current: Policy) => Policy | null
): Promise<Policy | null> {
	return withFileLock(policyPath(), () => {
		const current = loadPolicy();
		if (current === "unreadable") {
			throw new FibxError(
				ErrorCode.POLICY_BLOCKED,
				`Policy at ${policyPath()} cannot be read. Fix it, or run \`fibx policy clear --yes\` to start over.`,
				{ rule: "unreadable" }
			);
		}
		const next = change(current ?? {});
		if (next) savePolicy(next);
		return next;
	});
}

export function clearPolicy(): void {
	try {
		unlinkSync(policyPath());
	} catch (error) {
		// Already gone is not a failure — removing a policy that is not there
		// is the state the caller asked for. Anything else is: a bare catch
		// swallowed EACCES and EPERM too, so `fibx policy clear` on a
		// read-only config directory said "Signing policy removed" while the
		// policy was still on disk and still enforced.
		if (errnoOf(error) !== "ENOENT") throw error;
	}
}
