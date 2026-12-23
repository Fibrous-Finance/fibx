import { z } from "zod";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import {
	handleAaveAction,
	handleGetAaveMarkets,
	handleGetAaveStatus,
	type AaveActionArgs,
} from "../handlers/defi.js";
import { asTool, asWriteTool } from "./as-tool.js";
import { amountKey, tokenKey } from "./same-request.js";
import { AmountInput, SimulateInput, TokenInput } from "./schemas.js";

export function registerDefiTools(server: McpServer): RegisteredTool[] {
	return [
		server.registerTool(
			"get_aave_status",
			{
				title: "Aave Position",
				description:
					"What the session's wallet has supplied to and borrowed from Aave V3 on Base, per asset and in USD. `healthFactor` is " +
					"null without debt; below 1 the position is liquidated. `suppliedUSD` is everything supplied, `totalCollateralUSD` " +
					"only the part that counts against the debt.",
				inputSchema: z.object({}),
				annotations: {
					title: "Aave Position",
					readOnlyHint: true,
					destructiveHint: false,
					idempotentHint: true,
					openWorldHint: true,
				},
			},
			asTool(handleGetAaveStatus)
		),

		server.registerTool(
			"get_aave_markets",
			{
				title: "Aave Markets",
				description:
					"The Aave V3 markets on Base. Needs no wallet. APYs include compounding; `borrowAPY` is null where the asset cannot be " +
					"borrowed. A market with an `ltv` of 0% earns interest and gives no borrowing power. A frozen market takes no new supply or " +
					"borrow, a paused one nothing at all, and a supply past `supplyCap` is refused. Totals, caps and " +
					"`availableLiquidity` are in tokens, not USD; a cap of null means none.",
				inputSchema: z.object({}),
				annotations: {
					title: "Aave Markets",
					readOnlyHint: true,
					destructiveHint: false,
					idempotentHint: true,
					openWorldHint: true,
				},
			},
			asTool(handleGetAaveMarkets)
		),

		server.registerTool(
			"aave_action",
			{
				title: "Aave Supply, Borrow, Repay, Withdraw",
				description:
					"Supply, borrow, repay or withdraw on Aave V3, on Base, any approval included. Irreversible: confirm the action, " +
					"the amount and the token with the user first. Before a borrow or a withdrawal, run it with simulate: true and tell the " +
					"user `healthFactorBefore` and `healthFactorAfter` (null means no debt; below 1 the position is liquidated). Every step is " +
					"checked before the first is signed, and the call returns when the last has confirmed. With token ETH, a supply or repayment " +
					"wraps what is missing in WETH, a withdrawal comes out as ETH, and a borrow pays out WETH. When a later step fails, " +
					"`details.completed` lists the transactions that already went through, and the error says how to go on from there.",
				inputSchema: z.object({
					action: z.enum(["supply", "borrow", "repay", "withdraw"]),
					amount: AmountInput.describe(
						"Whole tokens as a plain decimal, like '0.1' or '100'. 'max' repays the whole debt or withdraws the whole supply"
					),
					token: TokenInput.describe(
						"Symbol or address of an Aave market, as get_aave_markets lists them, or ETH"
					),
					chain: z.enum(["base"]).default("base").describe("Aave is on Base only"),
					accept_risk: z
						.boolean()
						.optional()
						.describe(
							"A borrow or withdrawal that leaves the health factor under 1.1 fails with HEALTH_FACTOR. true allows it: only after the user has seen that number and accepts being close to liquidation"
						),
					simulate: SimulateInput,
				}),
				annotations: {
					title: "Aave Supply, Borrow, Repay, Withdraw",
					readOnlyHint: false,
					destructiveHint: true,
					idempotentHint: false,
					openWorldHint: true,
				},
			},
			asWriteTool(
				async ({ action, token, amount }: AaveActionArgs) => [
					action,
					await tokenKey(token, "base"),
					amountKey(amount),
				],
				handleAaveAction
			)
		),
	];
}
