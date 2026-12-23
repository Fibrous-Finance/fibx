import type { Address } from "viem";
import { readableSession } from "../../services/auth/session.js";
import { getChainConfig } from "../../services/chain/constants.js";
import { getWalletBalances } from "../../services/fibrous/balances.js";
import { runCommand } from "../../lib/cli-helpers.js";
import { formatTable, outputResult, type GlobalOptions } from "../../lib/format.js";

export async function balanceCommand(opts: GlobalOptions): Promise<void> {
	await runCommand(
		{ doing: "Fetching balances...", failed: "Failed to fetch balances" },
		async () => {
			const chain = getChainConfig(opts.chain);
			const wallet = readableSession().walletAddress as Address;
			return {
				wallet,
				chain: chain.name,
				balances: await getWalletBalances(wallet, chain),
			};
		},
		({ wallet, chain, balances }) => {
			if (opts.json) {
				// Last, so that a token called "wallet" cannot take its place.
				outputResult({ ...balances, wallet, chain }, opts);
				return;
			}
			console.log(`\n  Wallet: ${wallet}\n  Chain:  ${chain}\n`);
			const rows = Object.entries(balances).filter(([, amount]) => Number(amount) > 0);
			console.log(
				rows.length > 0 ? formatTable(["Token", "Balance"], rows) : "  No balances found."
			);
			console.log();
		},
		opts
	);
}
