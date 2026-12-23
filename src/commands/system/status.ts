import { isSessionExpired, loadSession } from "../../services/auth/session.js";
import { getChainConfig } from "../../services/chain/constants.js";
import { checkHealth } from "../../services/fibrous/health.js";
import { runCommand } from "../../lib/cli-helpers.js";
import { outputResult, type GlobalOptions } from "../../lib/format.js";

export async function statusCommand(opts: GlobalOptions): Promise<void> {
	await runCommand(
		{ doing: "Asking the Fibrous API...", failed: "Status check failed" },
		async () => {
			const chain = getChainConfig(opts.chain);
			const session = loadSession();
			const expired = session !== null && isSessionExpired(session);
			const health = await checkHealth(chain);
			return {
				chain: chain.name,
				chainId: chain.id,
				authenticated: session !== null && !expired,
				...(expired ? { sessionExpired: true } : {}),
				wallet: session?.walletAddress ?? "N/A",
				...(session ? { type: session.type } : {}),
				fibrous: health === null ? "✗ unreachable" : "✓ healthy",
			};
		},
		(data) => outputResult(data, opts),
		opts
	);
}
