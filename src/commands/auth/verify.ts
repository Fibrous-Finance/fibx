import { apiVerify } from "../../services/api/client.js";
import { replaceSession } from "../../services/auth/replace.js";
import { runCommand } from "../../lib/cli-helpers.js";
import { outputError, outputResult, type GlobalOptions } from "../../lib/format.js";
import { confirmKeyLoss, type ReplaceOptions } from "./confirm-key-loss.js";

export async function authVerifyCommand(
	email: string,
	code: string,
	opts: Pick<GlobalOptions, "json"> & ReplaceOptions
): Promise<void> {
	try {
		// Before the code is spent: it works once.
		await confirmKeyLoss("Signing in", opts);
	} catch (error) {
		outputError(error, opts);
		return;
	}

	await runCommand(
		{ doing: "Checking the code...", failed: "Verification failed" },
		async (spinner) => {
			const { userId, walletId, walletAddress, token, isExisting } = await apiVerify(
				email,
				code
			);
			await replaceSession({
				userId,
				walletId,
				walletAddress,
				userJwt: token,
				createdAt: new Date().toISOString(),
				type: "privy",
			});
			spinner.succeed(isExisting ? "Existing wallet connected" : "New wallet created");
			return { walletAddress, walletId, message: "You're ready to go!" };
		},
		(result) => outputResult(result, opts),
		opts
	);
}
