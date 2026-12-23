import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, FibxError } from "../lib/errors.js";

/**
 * Gets a person to agree to something, or throws.
 *
 * `question` is put to them; `command` is what they can run themselves when
 * nobody can be asked.
 */
export type Consent = (question: string, command: string) => Promise<void>;

/** For the app's own policy editor: pressing a button in it is the agreement. */
export const byClick: Consent = () => Promise.resolve();

const ANSWER_WITHIN_MS = 5 * 60 * 1000;

/**
 * Asks through the client's own dialog, which a model cannot answer.
 *
 * What needs this is whatever a model could be talked into by a web page it
 * read: lifting the limits it works under, choosing who tells it the balance,
 * deleting the only copy of a key. Where no answer comes back, from a client
 * without such a dialog or a user who is away, the refusal names the command,
 * so it stays the user's to run.
 */
export function fromClient(server: McpServer, signal: AbortSignal): Consent {
	return async (question, command) => {
		const answer = await server.server
			.elicitInput(
				{
					message: question,
					requestedSchema: {
						type: "object",
						properties: {
							confirm: { type: "boolean", title: "Yes, do this", default: false },
						},
						required: ["confirm"],
					},
				},
				{ signal, timeout: ANSWER_WITHIN_MS }
			)
			.catch((error: unknown) => {
				throw new FibxError(
					ErrorCode.CONFIRMATION_REQUIRED,
					`${question} Only the user can decide this, and no answer came from them through this client. They can run \`${command}\` in a terminal.`,
					{ command },
					{ cause: error }
				);
			});
		if (answer.action === "accept" && answer.content?.confirm === true) return;
		throw new FibxError(
			ErrorCode.CONFIRMATION_REQUIRED,
			"The user did not agree, so nothing changed. Do not ask again unless they bring it up.",
			{ answer: answer.action }
		);
	};
}
