import { apiLogin } from "../../services/api/client.js";
import { runCommand } from "../../lib/cli-helpers.js";
import { outputResult, type GlobalOptions } from "../../lib/format.js";

export async function authLoginCommand(
	email: string,
	opts: Pick<GlobalOptions, "json">
): Promise<void> {
	await runCommand(
		{ doing: "Sending the code...", done: "Code sent", failed: "Failed to send the code" },
		() => apiLogin(email),
		() =>
			outputResult(
				{
					email,
					message: `OTP sent to ${email}. Run: fibx auth verify ${email} <code>`,
				},
				opts
			),
		opts
	);
}
