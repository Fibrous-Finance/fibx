import { lostWithSession } from "../../services/auth/session.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";

export interface ReplaceOptions {
	/** From `--yes`: the user has already said that the imported key may go. */
	yes?: boolean;
}

/**
 * Before a session that holds an imported key is replaced or cleared: FibX may
 * have the only copy, and nothing brings it back. Every other session can be
 * had again by signing in, so none of them is asked about.
 */
export async function confirmKeyLoss(action: string, { yes }: ReplaceOptions): Promise<void> {
	const lost = yes ? null : lostWithSession();
	if (!lost) return;

	const loss = `${action} deletes ${lost}.`;
	// stderr as well: with it redirected, this waits on a question nobody sees.
	if (![process.stdin, process.stdout, process.stderr].every((stream) => stream.isTTY)) {
		throw new FibxError(
			ErrorCode.CONFIRMATION_REQUIRED,
			`${loss} There is no terminal to confirm it in. If the key is kept somewhere else, run this again with --yes.`
		);
	}
	const { default: confirm } = await import("@inquirer/confirm");
	const agreed = await confirm(
		{ message: `${loss} Continue?`, default: false },
		// The question is not part of the result.
		{ output: process.stderr }
	);
	if (!agreed) throw new FibxError(ErrorCode.CANCELLED, "Nothing changed.");
}
