import { z } from "zod";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import { RULE_HELP } from "../../services/policy/rules.js";
import { fromClient } from "../consent.js";
import { handleClearPolicyRule, handleGetPolicy, handleSetPolicyRule } from "../handlers/policy.js";
import { asTool } from "./as-tool.js";

/** Shared with the app's own versions of these tools. */
export const SetRuleInput = z.object({
	rule: z.string().max(200).describe(`One of: ${RULE_HELP}`),
	value: z
		.string()
		.max(5_000)
		.describe(
			"A decimal amount in whole tokens, a percentage for maxSlippage, a date (YYYY-MM-DD) for expiry, or a comma-separated list"
		),
});

export const ClearRuleInput = z.object({
	// min(1): an empty form field sends "", which is not a rule.
	rule: z.string().min(1).max(200).optional().describe("The rule to remove"),
	// A literal rather than a boolean default: removing everything has to be
	// said, not reached by leaving `rule` out.
	all: z
		.literal(true)
		.optional()
		.describe("true removes the whole policy. Pass this or `rule`, not both"),
});

export function registerPolicyTools(server: McpServer): RegisteredTool[] {
	return [
		server.registerTool(
			"get_policy",
			{
				title: "Signing Policy",
				description:
					"The limits the user put on what FibX signs, from a file on their machine. `active` comes with the rules, `absent` " +
					"means nothing is limited, and `unreadable` means the file is damaged and nothing will be signed.",
				inputSchema: z.object({}),
				annotations: {
					title: "Signing Policy",
					readOnlyHint: true,
					destructiveHint: false,
					idempotentHint: true,
					openWorldHint: false,
				},
			},
			asTool(handleGetPolicy)
		),
		server.registerTool(
			"set_policy_rule",
			{
				title: "Set Policy Rule",
				description:
					"Set one limit on what FibX signs, replacing its previous value. Tightening works at once. Anything that would let " +
					"FibX sign more than now is put to the user first. maxValue, dailyValue and maxFee count the native coin; maxToken " +
					"and dailyToken count one token (base.maxToken.USDC). The daily ones cover a rolling 24 hours. allowedRecipients " +
					"limits who can receive coins and tokens. allowedDestinations limits the contracts and addresses a transaction is " +
					"sent to, which for a token is the token's contract, so it does not limit who receives tokens.",
				inputSchema: SetRuleInput,
				annotations: {
					title: "Set Policy Rule",
					// Replaces an existing rule, and hosts key their approval
					// prompt off this: it must never claim to be additive.
					readOnlyHint: false,
					destructiveHint: true,
					idempotentHint: true,
					openWorldHint: false,
				},
			},
			asTool((args: { rule: string; value: string }, { signal }) =>
				handleSetPolicyRule(args, fromClient(server, signal))
			)
		),
		server.registerTool(
			"clear_policy_rule",
			{
				title: "Remove Policy Rule",
				description:
					"Remove one limit with `rule`, or the whole policy with `all: true`. Either lets FibX sign more than now, so the user " +
					"is asked first. Never use it to get past a POLICY_BLOCKED refusal.",
				inputSchema: ClearRuleInput,
				annotations: {
					title: "Remove Policy Rule",
					readOnlyHint: false,
					destructiveHint: true,
					idempotentHint: true,
					openWorldHint: false,
				},
			},
			asTool((args: { rule?: string; all?: true }, { signal }) =>
				handleClearPolicyRule(args, fromClient(server, signal))
			)
		),
	];
}
