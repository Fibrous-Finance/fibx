import { replaceSession } from "../../services/auth/replace.js";
import { outputError, outputResult, success, type GlobalOptions } from "../../lib/format.js";
import { confirmKeyLoss, type ReplaceOptions } from "./confirm-key-loss.js";

export async function logoutCommand(
	opts: Pick<GlobalOptions, "json"> & ReplaceOptions
): Promise<void> {
	try {
		await confirmKeyLoss("Logging out", opts);
		await replaceSession(null);
		if (opts.json) outputResult({ ok: true, message: "Logged out. Session cleared." }, opts);
		else console.log(success("Logged out. Session cleared."));
	} catch (error) {
		outputError(error, opts);
	}
}
