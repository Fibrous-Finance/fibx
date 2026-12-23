import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import { z } from "zod";
import { renderQrDataUri } from "../../services/walletconnect/qr.js";
import { slippageSchema } from "../../lib/validation.js";
import { byClick } from "../consent.js";
import { handleListTokens, handleOpenFibx } from "../handlers/app.js";
import {
	byClickOn,
	handleConnectWallet,
	handleLogout,
	type ShownWallet,
} from "../handlers/auth.js";
import { handleClearPolicyRule, handleSetPolicyRule } from "../handlers/policy.js";
import { APP_URI } from "../ui.js";
import { asTool } from "./as-tool.js";
import { ClearRuleInput, SetRuleInput } from "./policy.js";
import { ChainInput } from "./schemas.js";

export function registerAppTools(server: McpServer): RegisteredTool[] {
	return [
		// The only tool bound to a ui:// resource, and read-only: opening the app
		// changes nothing, every write happens from a click inside it.
		server.registerTool(
			"open_fibx",
			{
				title: "Open FibX",
				// Tells every host the same truth. A model cannot know whether its
				// host draws UI, and an earlier wording that sent it elsewhere
				// "without UI" was read as a reason to skip the app where there is.
				description:
					"Start here for anything about the wallet, a balance, a quote or a swap. One read-only call returns the session, the " +
					"balances on a chain, the signing policy and, with from, to and amount, a quote. Where the host can draw it, the user " +
					"also gets the FibX app and presses Swap themselves; the result is complete JSON either way. Executes nothing.",
				inputSchema: z.object({
					chain: ChainInput,
					from: z
						.string()
						.max(100)
						.optional()
						.describe("Token to sell, to fill in the swap form"),
					to: z
						.string()
						.max(100)
						.optional()
						.describe("Token to buy, to fill in the swap form"),
					amount: z
						.string()
						.max(100)
						.optional()
						.describe("Amount to sell, in whole tokens"),
					slippage: slippageSchema.optional().describe("Slippage percent for the quote"),
				}),
				annotations: {
					title: "Open FibX",
					readOnlyHint: true,
					destructiveHint: false,
					idempotentHint: true,
					openWorldHint: true,
				},
				// The flat key is what hosts built before the spec settled read.
				_meta: { ui: { resourceUri: APP_URI }, "ui/resourceUri": APP_URI },
			},
			asTool(handleOpenFibx)
		),

		server.registerTool(
			"list_tokens",
			{
				title: "Supported Tokens",
				description:
					"The tokens FibX trades and sends on a chain: symbol, name, address, decimals and USD price where known. It is a short, " +
					"curated list; a token that is not on it is not supported.",
				inputSchema: z.object({ chain: ChainInput }),
				annotations: {
					title: "Supported Tokens",
					readOnlyHint: true,
					destructiveHint: false,
					idempotentHint: true,
					openWorldHint: true,
				},
			},
			asTool(handleListTokens)
		),
	];
}

/** Hidden from the model by the host, as the MCP Apps spec has it. */
const APP_ONLY = { ui: { visibility: ["app"] } };

const ShownWalletInput = z.object({
	walletAddress: z.string().max(100).nullish().describe("The address the card shows"),
	sessionType: z.string().max(100).nullish().describe("The session type the card shows"),
});

/**
 * What the app's buttons call: the same actions as the tools a model has, with
 * the click standing in for the question a model's call would raise.
 *
 * Registered switched off. Only a client that says it runs MCP Apps knows to
 * keep them from its model, so nobody else is offered them.
 */
export function registerAppActions(server: McpServer): RegisteredTool[] {
	const forApp = (title: string, description: string) => ({
		title,
		description: `${description} For the FibX app's own buttons.`,
		annotations: {
			title,
			readOnlyHint: false,
			destructiveHint: true,
			openWorldHint: false,
		},
		_meta: APP_ONLY,
	});
	const actions = [
		server.registerTool(
			"app_set_policy_rule",
			{ ...forApp("Set Policy Rule", "Sets one policy rule."), inputSchema: SetRuleInput },
			asTool((args: { rule: string; value: string }) => handleSetPolicyRule(args, byClick))
		),
		server.registerTool(
			"app_clear_policy_rule",
			{
				...forApp("Remove Policy Rule", "Removes one policy rule, or the policy."),
				inputSchema: ClearRuleInput,
			},
			asTool((args: { rule?: string; all?: true }) => handleClearPolicyRule(args, byClick))
		),
		server.registerTool(
			"app_connect_wallet",
			{
				...forApp("Connect a Wallet", "Starts a WalletConnect pairing."),
				inputSchema: ShownWalletInput,
			},
			asTool(async (shown: ShownWallet) => {
				const pairing = await handleConnectWallet(byClickOn(shown));
				return { ...pairing, qrDataUri: await renderQrDataUri(pairing.uri) };
			})
		),
		server.registerTool(
			"app_logout",
			{ ...forApp("Log Out", "Ends the session."), inputSchema: ShownWalletInput },
			asTool((shown: ShownWallet) => handleLogout(byClickOn(shown)))
		),
	];
	for (const action of actions) action.disable();
	return actions;
}
