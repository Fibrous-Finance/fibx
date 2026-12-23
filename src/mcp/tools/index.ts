import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAppTools } from "./app.js";
import { registerAuthTools } from "./auth.js";
import { registerDefiTools } from "./defi.js";
import { registerPolicyTools } from "./policy.js";
import { registerTradeTools } from "./trade.js";
import { registerWalletTools } from "./wallet.js";

export interface ToolCategory {
	name: string;
	count: number;
}

/**
 * Registers every tool, or only those that change nothing.
 *
 * Read-only is decided by each tool's own annotation, so a new tool cannot be
 * forgotten here: one that does not say it only reads is left out.
 */
export function registerTools(
	server: McpServer,
	{ readOnly }: { readOnly: boolean }
): ToolCategory[] {
	const groups: [name: string, tools: RegisteredTool[]][] = [
		["App", registerAppTools(server)],
		["Wallet", registerWalletTools(server)],
		["Trading", registerTradeTools(server)],
		["Aave V3", registerDefiTools(server)],
		["Policy", registerPolicyTools(server)],
		["Session & RPC", registerAuthTools(server)],
	];
	return groups.map(([name, tools]) => {
		const kept = tools.filter((tool) => !readOnly || tool.annotations?.readOnlyHint === true);
		for (const tool of tools) if (!kept.includes(tool)) tool.remove();
		return { name, count: kept.length };
	});
}
