import { isSessionExpired, readableSession } from "../../services/auth/session.js";
import { outputError, outputResult, type GlobalOptions } from "../../lib/format.js";

export function walletsCommand(opts: Pick<GlobalOptions, "json">): void {
	try {
		const session = readableSession();
		outputResult(
			{
				address: session.walletAddress,
				walletId: session.walletId ?? "N/A",
				type: session.type,
				createdAt: session.createdAt,
				...(isSessionExpired(session) ? { expired: true } : {}),
			},
			opts
		);
	} catch (error) {
		outputError(error, opts);
	}
}
