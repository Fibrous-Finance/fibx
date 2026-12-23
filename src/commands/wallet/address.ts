import { readableSession } from "../../services/auth/session.js";
import { outputError, outputResult, type GlobalOptions } from "../../lib/format.js";

export function addressCommand(opts: Pick<GlobalOptions, "json">): void {
	try {
		const { walletAddress, walletId } = readableSession();
		outputResult({ address: walletAddress, walletId: walletId ?? "N/A" }, opts);
	} catch (error) {
		outputError(error, opts);
	}
}
