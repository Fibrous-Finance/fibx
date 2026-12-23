import type { ChainName } from "../../services/chain/constants.js";
import { getHistory, type HistoryItem } from "../../services/activity/history.js";
import { runCommand } from "../../lib/cli-helpers.js";
import { formatTable, outputResult, type GlobalOptions } from "../../lib/format.js";

export interface HistoryOptions extends Pick<GlobalOptions, "json"> {
	limit: number;
	/** Undefined unless `--chain` was given: a history covers every chain. */
	chain?: ChainName;
}

const short = (hex: string) => `${hex.slice(0, 6)}…${hex.slice(-4)}`;

function describe({ amount, token }: HistoryItem): string {
	if (amount === undefined) return "";
	return token === undefined
		? amount
		: `${amount} ${token.startsWith("0x") ? short(token) : token}`;
}

export async function historyCommand({ json, limit, chain }: HistoryOptions): Promise<void> {
	await runCommand(
		{ doing: "Reading the activity log...", failed: "Failed to read the activity log" },
		() => getHistory(limit, chain),
		(transactions) => {
			if (json) {
				outputResult({ count: transactions.length, transactions }, { json });
				return;
			}
			if (transactions.length === 0) {
				const where = chain ? ` for ${chain}` : "";
				console.log(
					`\n  Nothing on record${where}. FibX records what it signs on this machine since version 0.11.0.\n`
				);
				return;
			}
			const rows = transactions.map((item) => [
				item.at.slice(0, 16).replace("T", " "),
				item.chain,
				item.action,
				describe(item),
				item.recipient ? short(item.recipient) : "",
				item.txHash ?? "no hash: it may not have gone out",
			]);
			const headers = ["Signed (UTC)", "Chain", "Action", "Amount", "To", "Transaction"];
			console.log(`\n${formatTable(headers, rows)}\n`);
			console.log(
				"  Signed, not necessarily confirmed: fibx tx-status <hash> has the outcome.\n"
			);
		},
		{ json }
	);
}
