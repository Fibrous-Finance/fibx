import type { Address } from "viem";
import { getHistory } from "../../services/activity/history.js";
import { readableSession } from "../../services/auth/session.js";
import { executeRevoke, listApprovals } from "../../services/chain/approvals.js";
import { explorerTxUrl, getChainConfig, type ChainName } from "../../services/chain/constants.js";
import { describePreview, SIMULATION } from "../../services/chain/simulate.js";
import { getTxStatus, validateHash } from "../../services/chain/tx-status.js";
import { getWalletBalances } from "../../services/fibrous/balances.js";
import { executeSend } from "../../services/trade/send.js";
import type { ToolContext } from "../tools/as-tool.js";

export async function handleGetBalance({ chain }: { chain: string }) {
	const config = getChainConfig(chain);
	const wallet = readableSession().walletAddress as Address;
	return {
		wallet,
		chain: config.name,
		native: { symbol: config.nativeSymbol, reserve: config.nativeReserve },
		balances: await getWalletBalances(wallet, config),
	};
}

export interface SendArgs {
	amount: string;
	recipient: string;
	token?: string;
	chain: string;
	simulate?: boolean;
}

export async function handleSendTokens(args: SendArgs, { signal, report }: ToolContext) {
	report("Asking for the transfer to be signed");
	const outcome = await executeSend({ ...args, signal });
	const { chain } = outcome;
	const terms = {
		amount: outcome.amount,
		token: outcome.symbol,
		recipient: outcome.recipient,
		chain: chain.name,
	};
	if (!outcome.simulated) return { txHash: outcome.hash, ...terms, explorer: outcome.explorer };
	return {
		success: true,
		mode: SIMULATION,
		...terms,
		...describePreview(outcome, chain),
	};
}

export async function handleGetTxStatus({ hash, chain }: { hash: string; chain: string }) {
	const config = getChainConfig(chain);
	const checked = validateHash(hash);
	return {
		hash: checked,
		chain: config.name,
		...(await getTxStatus(config, checked)),
		explorer: explorerTxUrl(config, checked),
	};
}

export async function handleGetPortfolio() {
	// Three chains and Aave: loaded when somebody asks.
	const { getPortfolio } = await import("../../services/portfolio/portfolio.js");
	return getPortfolio();
}

export async function handleGetActivity({ limit, chain }: { limit: number; chain?: ChainName }) {
	const transactions = await getHistory(limit, chain);
	return { count: transactions.length, transactions };
}

export async function handleGetApprovals({ chain }: { chain: string }) {
	const config = getChainConfig(chain);
	const wallet = readableSession().walletAddress as Address;
	const { approvals, unread } = await listApprovals(wallet, config);
	return {
		wallet,
		chain: config.name,
		approvals: approvals.map(({ token, spender, amount }) => ({
			token: token.symbol,
			amount,
			spender: spender.name,
			spenderAddress: spender.address,
		})),
		...(unread.length > 0 ? { unread } : {}),
	};
}

export interface RevokeArgs {
	token: string;
	spender?: string;
	chain: string;
	simulate?: boolean;
}

export async function handleRevokeApproval(args: RevokeArgs, { signal, report }: ToolContext) {
	const { chain, token, revoked, preview } = await executeRevoke({
		...args,
		signal,
		onSent: (hash, spender) => report(`Revocation for ${spender.name} sent (${hash})`),
	});
	const terms = { token: token.symbol, chain: chain.name };
	if (revoked.length === 0) {
		return { success: true, ...terms, revoked, message: "Nothing is approved. Nothing to do." };
	}
	const steps = revoked.map(({ spender, amount, hash, explorer }) => ({
		spender: spender.name,
		spenderAddress: spender.address,
		allowance: amount,
		...(hash ? { txHash: hash, explorer } : {}),
	}));
	return {
		success: true,
		...(args.simulate ? { mode: SIMULATION } : {}),
		...terms,
		revoked: steps,
		...(preview ? describePreview(preview, chain) : {}),
	};
}
