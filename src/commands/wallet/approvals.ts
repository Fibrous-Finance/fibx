import type { Address } from "viem";
import { readableSession } from "../../services/auth/session.js";
import { executeRevoke, listApprovals } from "../../services/chain/approvals.js";
import { explorerTxUrl, getChainConfig } from "../../services/chain/constants.js";
import { waitForSuccess } from "../../services/chain/receipt.js";
import { describePreview, SIMULATION } from "../../services/chain/simulate.js";
import { runCommand } from "../../lib/cli-helpers.js";
import {
	formatResult,
	formatTable,
	outputResult,
	warn,
	type GlobalOptions,
} from "../../lib/format.js";

export async function approvalsCommand(opts: GlobalOptions): Promise<void> {
	await runCommand(
		{ doing: "Reading allowances...", failed: "Failed to read allowances" },
		async () => {
			const chain = getChainConfig(opts.chain);
			const wallet = readableSession().walletAddress as Address;
			return { wallet, chain: chain.name, ...(await listApprovals(wallet, chain)) };
		},
		({ wallet, chain, approvals, unread }) => {
			const rows = approvals.map(({ token, spender, amount }) => ({
				token: token.symbol,
				amount,
				spender: spender.name,
				spenderAddress: spender.address,
			}));
			if (opts.json) {
				outputResult({ wallet, chain, approvals: rows, unread }, opts);
				return;
			}
			console.log();
			if (rows.length > 0) {
				const headers = ["Token", "Allowance", "Spender", "Address"];
				const elsewhere = chain === "base" ? "" : ` --chain ${chain}`;
				console.log(
					formatTable(
						headers,
						rows.map((row) => Object.values(row))
					)
				);
				console.log(`\n  Take one back with: fibx revoke <token>${elsewhere}`);
			} else if (unread.length === 0) {
				console.log(`  Neither Fibrous nor Aave may spend anything on ${chain}.`);
			}
			if (unread.length > 0) {
				console.log(
					warn(`Could not read these, so they may be approved: ${unread.join(", ")}`)
				);
			}
			console.log();
		},
		opts
	);
}

export interface RevokeOptions extends GlobalOptions {
	spender?: string;
	simulate?: boolean;
}

export async function revokeCommand(token: string, opts: RevokeOptions): Promise<void> {
	await runCommand(
		{ doing: "Reading allowances...", failed: "Revocation failed" },
		async (spinner) => {
			const outcome = await executeRevoke({
				token,
				spender: opts.spender,
				chain: opts.chain,
				simulate: opts.simulate,
				onSent: (hash, spender) => {
					spinner.info(`Revocation sent (${spender.name}): ${hash}`);
					spinner.start("Waiting for it to confirm...");
				},
			});
			const { chain, preview } = outcome;
			const revoked = [];
			for (const { spender, amount, hash } of outcome.revoked) {
				// Not always the hash that was sent: a wallet can speed one up.
				const landed =
					hash && (await waitForSuccess(chain, hash, "Revocation")).transactionHash;
				revoked.push({
					spender: spender.name,
					spenderAddress: spender.address,
					allowance: amount,
					...(landed ? { txHash: landed, explorer: explorerTxUrl(chain, landed) } : {}),
				});
			}
			const symbol = outcome.token.symbol;
			if (revoked.length > 0) {
				spinner.succeed(opts.simulate ? "Simulation complete" : `${symbol} revoked`);
			} else {
				const from = opts.spender ?? "Fibrous or Aave";
				spinner.info(
					`No approval of ${symbol} on ${chain.name} to take back from ${from}.`
				);
			}

			return {
				...(opts.simulate ? { mode: SIMULATION } : {}),
				token: symbol,
				chain: chain.name,
				revoked,
				...(preview ? describePreview(preview, chain) : {}),
			};
		},
		(result) => {
			if (opts.json) {
				outputResult(result, opts);
				return;
			}
			const { revoked, ...common } = result;
			for (const one of revoked) console.log(`${formatResult({ ...common, ...one })}\n`);
		},
		opts
	);
}
