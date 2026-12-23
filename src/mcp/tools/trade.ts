import { z } from "zod";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import { DEFAULT_MAX_PRICE_IMPACT } from "../../services/trade/pair.js";
import { handleGetQuote } from "../handlers/quote.js";
import { handleSwapTokens, type SwapArgs } from "../handlers/trade.js";
import { asTool, asWriteTool } from "./as-tool.js";
import { amountKey, tokenKey } from "./same-request.js";
import { AmountInput, ChainInput, SimulateInput, SlippageInput, TokenInput } from "./schemas.js";

export function registerTradeTools(server: McpServer): RegisteredTool[] {
	return [
		server.registerTool(
			"get_quote",
			{
				title: "Swap Quote",
				description:
					"What a swap would give right now, through Fibrous. No wallet needed, nothing is signed. `quote.minReceived` is the " +
					"least the swap would accept at this slippage: pass it to swap_tokens as min_received. `quote.priceImpact` is the " +
					"percentage of value lost to thin liquidity, estimated from spot prices; null means a price is missing, so the cost " +
					"is unknown. Where the host draws UI, open_fibx shows the same quote in an app the user can swap from.",
				inputSchema: z.object({
					amount: AmountInput,
					from_token: TokenInput.describe("The token to sell, as symbol or address"),
					to_token: TokenInput.describe("The token to buy, as symbol or address"),
					chain: ChainInput,
					slippage: SlippageInput,
				}),
				annotations: {
					title: "Swap Quote",
					readOnlyHint: true,
					destructiveHint: false,
					idempotentHint: true,
					openWorldHint: true,
				},
			},
			asTool(handleGetQuote)
		),

		server.registerTool(
			"swap_tokens",
			{
				title: "Swap Tokens",
				description:
					"Swap one token for another through Fibrous, approval included. Irreversible: confirm the amount, both tokens and the " +
					"chain with the user first. Wrapping and unwrapping the native coin work the same way, at 1:1. Returns once the " +
					"transaction is sent, not when it lands: follow with get_tx_status. simulate: true checks the balance, the price and the " +
					"signing policy, runs the swap and sends nothing; `simulated` says when the chain could not run the swap itself. " +
					"PRICE_MOVED means the price fell below min_received: quote again.",
				inputSchema: z.object({
					amount: AmountInput,
					from_token: TokenInput.describe("The token to sell, as symbol or address"),
					to_token: TokenInput.describe("The token to buy, as symbol or address"),
					chain: ChainInput,
					slippage: SlippageInput,
					min_received: AmountInput.optional().describe(
						"`quote.minReceived` from the quote the user agreed to. The swap never accepts less. Always pass it when there was a quote"
					),
					max_price_impact: z
						.number()
						.min(0)
						.max(100)
						.optional()
						.describe(
							`Percent of the value the swap may lose to thin liquidity, ${DEFAULT_MAX_PRICE_IMPACT} by default. Raise it only when the user accepts that loss; 100 accepts any, an unknown one too`
						),
					wallet: z
						.string()
						.max(100)
						.optional()
						.describe(
							"The address the user expects to pay. Fails if another wallet signs"
						),
					simulate: SimulateInput,
				}),
				annotations: {
					title: "Swap Tokens",
					readOnlyHint: false,
					destructiveHint: true,
					idempotentHint: false,
					openWorldHint: true,
				},
			},
			asWriteTool(
				async ({ chain, from_token, to_token, amount }: SwapArgs) => [
					chain,
					await tokenKey(from_token, chain),
					await tokenKey(to_token, chain),
					amountKey(amount),
				],
				handleSwapTokens
			)
		),
	];
}
