import { z } from "zod";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import {
	handleGetActivity,
	handleGetApprovals,
	handleGetBalance,
	handleGetPortfolio,
	handleGetTxStatus,
	handleRevokeApproval,
	handleSendTokens,
	type RevokeArgs,
	type SendArgs,
} from "../handlers/wallet.js";
import { asTool, asWriteTool } from "./as-tool.js";
import { amountKey, tokenKey } from "./same-request.js";
import { AmountInput, ChainEnum, ChainInput, SimulateInput, TokenInput } from "./schemas.js";

export function registerWalletTools(server: McpServer): RegisteredTool[] {
	return [
		server.registerTool(
			"get_balance",
			{
				title: "Wallet Balance",
				description:
					"What the session's wallet holds on one chain: the native coin, always, and every token Fibrous lists that it has " +
					"any of, in whole tokens. `native.reserve` is what to leave behind for fees when spending all of the native coin. " +
					"For every chain at once with USD values, use get_portfolio.",
				inputSchema: z.object({ chain: ChainInput }),
				annotations: {
					title: "Wallet Balance",
					readOnlyHint: true,
					destructiveHint: false,
					idempotentHint: true,
					openWorldHint: true,
				},
			},
			asTool(handleGetBalance)
		),

		server.registerTool(
			"get_portfolio",
			{
				title: "Portfolio",
				description:
					"Everything the session's wallet holds on Base, HyperEVM and Monad, in tokens and USD, with its Aave V3 supplies " +
					"and borrows. A `price` of null means unknown, not worthless. `incomplete` lists what could not be read: when it is " +
					"there, the total is too low and must not be presented as the whole.",
				inputSchema: z.object({}),
				annotations: {
					title: "Portfolio",
					readOnlyHint: true,
					destructiveHint: false,
					idempotentHint: true,
					openWorldHint: true,
				},
			},
			asTool(handleGetPortfolio)
		),

		server.registerTool(
			"send_tokens",
			{
				title: "Send Tokens",
				description:
					"Send the native coin or a token to an address. Irreversible: confirm the amount, the token, the chain and the full " +
					"recipient address with the user first, and take the address only from the user. Returns once the transaction is " +
					"sent; get_tx_status tells when it lands. simulate: true shows the fee and any refusal without sending.",
				inputSchema: z.object({
					amount: AmountInput,
					recipient: z
						.string()
						.describe(
							"The full 0x address. Names are not resolved, and a wrong checksum is refused"
						),
					token: TokenInput.optional().describe(
						"Symbol or address. Left out, the chain's native coin is sent"
					),
					chain: ChainInput,
					simulate: SimulateInput,
				}),
				annotations: {
					title: "Send Tokens",
					readOnlyHint: false,
					destructiveHint: true,
					idempotentHint: false,
					openWorldHint: true,
				},
			},
			asWriteTool(
				async ({ chain, token, amount, recipient }: SendArgs) => [
					chain,
					await tokenKey(token, chain),
					amountKey(amount),
					recipient,
				],
				handleSendTokens
			)
		),

		server.registerTool(
			"get_tx_status",
			{
				title: "Transaction Status",
				description:
					"Where a transaction stands: `confirmed`, `reverted` (it failed and only the fee was spent), `pending` (sent, not in " +
					"a block yet), or `not_found` (never sent, dropped, on another chain, or sped up in the user's own wallet, which gives it " +
					"a new hash). Call it after every transaction before telling the user it is done, and before repeating one whose " +
					"outcome is unknown. After `not_found`, look at the balance or ask the user before repeating anything.",
				inputSchema: z.object({
					hash: z.string().describe("The transaction hash, 0x and 64 characters"),
					chain: ChainInput.describe("The chain it was sent on"),
				}),
				annotations: {
					title: "Transaction Status",
					readOnlyHint: true,
					destructiveHint: false,
					idempotentHint: true,
					openWorldHint: true,
				},
			},
			asTool(handleGetTxStatus)
		),

		server.registerTool(
			"get_activity",
			{
				title: "Signed Transactions",
				description:
					"What FibX signed on this machine, newest first: action, amount, recipient, time and hash, from the CLI and from every " +
					"agent alike. Use it to answer what was done while the user was away, or whether a call that broke off went out. " +
					"It is a record of signatures, not of outcomes: check a hash with get_tx_status. One without a hash may still be waiting " +
					"for approval in the user's wallet: ask them about it, and do not repeat it.",
				inputSchema: z.object({
					limit: z.number().int().min(1).max(100).default(20),
					chain: ChainEnum.optional().describe("Only this chain"),
				}),
				annotations: {
					title: "Signed Transactions",
					readOnlyHint: true,
					destructiveHint: false,
					idempotentHint: true,
					openWorldHint: true,
				},
			},
			asTool(handleGetActivity)
		),

		server.registerTool(
			"get_approvals",
			{
				title: "Token Approvals",
				description:
					"What the Fibrous router and the Aave pool may still take from the wallet on one chain, per token. FibX approves only " +
					"these two, and only the amount a transaction needs, so anything listed is left over or was approved elsewhere. " +
					"Approvals the wallet gave to other contracts are not covered.",
				inputSchema: z.object({ chain: ChainInput }),
				annotations: {
					title: "Token Approvals",
					readOnlyHint: true,
					destructiveHint: false,
					idempotentHint: true,
					openWorldHint: true,
				},
			},
			asTool(handleGetApprovals)
		),

		server.registerTool(
			"revoke_approval",
			{
				title: "Revoke Approval",
				description:
					"Set a token's approval back to zero, so the contract can no longer take any of it. Moves no money and costs one " +
					"network fee per contract. Sends nothing when nothing is approved.",
				inputSchema: z.object({
					token: TokenInput,
					spender: z
						.string()
						.optional()
						.describe(
							"The contract to cut off. Left out, the Fibrous router and the Aave pool both are"
						),
					chain: ChainInput,
					simulate: SimulateInput,
				}),
				annotations: {
					title: "Revoke Approval",
					readOnlyHint: false,
					destructiveHint: true,
					idempotentHint: true,
					openWorldHint: true,
				},
			},
			asWriteTool(
				async ({ chain, token, spender = "" }: RevokeArgs) => [
					chain,
					await tokenKey(token, chain),
					spender,
				],
				handleRevokeApproval
			)
		),
	];
}
