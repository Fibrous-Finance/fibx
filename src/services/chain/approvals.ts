import type { Address, Hash } from "viem";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import { formatAmount } from "../../lib/parseAmount.js";
import { validateAddress } from "../../lib/validation.js";
import { requireSession } from "../auth/session.js";
import { getTokens, resolveToken, type Token } from "../fibrous/tokens.js";
import { explorerTxUrl, getChainConfig, type ChainConfig } from "./constants.js";
import { encodeApprove, ERC20_ABI, getAllowance } from "./erc20.js";
import { getPublicClient } from "./rpc.js";
import { createSigner, type TxRequest } from "./signer.js";
import { previewTransactions, type Preview } from "./simulate.js";
import { spendersOn, type Spender } from "./spenders.js";

export interface Approval {
	token: Token;
	spender: Spender;
	/** Whole tokens, or "unlimited". */
	amount: string;
}

/**
 * Tokens spell "no limit" differently — the largest uint256, uint96, or either
 * less what was spent since — and none of them has a supply near this.
 */
const UNLIMITED = 2n ** 95n;

const describeAllowance = (allowance: bigint, decimals: number) =>
	allowance >= UNLIMITED ? "unlimited" : formatAmount(allowance, decimals);

/**
 * What the contracts FibX approves may still take from a wallet.
 *
 * Only those contracts, and only the tokens Fibrous lists: finding every
 * approval a wallet ever gave takes an indexer.
 */
export async function listApprovals(
	owner: Address,
	chain: ChainConfig
): Promise<{ approvals: Approval[]; unread: string[] }> {
	const tokens = (await getTokens(chain)).filter((t) => t.address !== chain.nativeTokenAddress);
	const pairs = tokens.flatMap((token) =>
		spendersOn(chain).map((spender) => ({ token, spender }))
	);
	const results = await getPublicClient(chain).multicall({
		contracts: pairs.map(({ token, spender }) => ({
			address: token.address,
			abi: ERC20_ABI,
			functionName: "allowance" as const,
			args: [owner, spender.address] as const,
		})),
	});

	const approvals: Approval[] = [];
	const unread = new Set<string>();
	results.forEach(({ status, result }, i) => {
		const { token, spender } = pairs[i]!;
		if (status === "failure") unread.add(token.symbol);
		else if (result > 0n) {
			const amount = describeAllowance(result, token.decimals);
			approvals.push({ token, spender, amount });
		}
	});
	if (results.length > 0 && results.every(({ status }) => status === "failure")) {
		throw new FibxError(ErrorCode.RPC_ERROR, `Could not read any allowance on ${chain.name}.`);
	}
	return { approvals, unread: [...unread] };
}

export interface RevokeRequest {
	/** Symbol or address. */
	token: string;
	/** A contract FibX did not approve itself. Without it, every one it did. */
	spender?: string;
	chain: string;
	simulate?: boolean;
	signal?: AbortSignal;
	onSent?: (hash: Hash, spender: Spender) => void;
}

export interface RevokeOutcome {
	chain: ChainConfig;
	token: Token;
	/** Empty when nothing was approved: no transaction is needed then. */
	revoked: { spender: Spender; amount: string; hash?: Hash; explorer?: string }[];
	/** For a simulated run. */
	preview?: Preview;
}

/** Sets a token's allowance back to zero, for one spender or for all of FibX's own. */
export async function executeRevoke(request: RevokeRequest): Promise<RevokeOutcome> {
	const chain = getChainConfig(request.chain);
	const session = requireSession();
	const token = await resolveToken(request.token, chain);
	if (token.address === chain.nativeTokenAddress) {
		throw new FibxError(
			ErrorCode.VALIDATION_ERROR,
			`${token.symbol} is ${chain.name}'s own coin. Contracts cannot be approved to spend it.`
		);
	}

	const signer = await createSigner(session, chain);
	const known = spendersOn(chain);
	const wanted = request.spender === undefined ? undefined : validateAddress(request.spender);
	const candidates = wanted
		? [
				known.find((s) => s.address.toLowerCase() === wanted.toLowerCase()) ?? {
					name: "Another contract",
					address: wanted,
				},
			]
		: known;

	const allowances = await Promise.all(
		candidates.map((spender) =>
			getAllowance(signer.publicClient, token.address, signer.address, spender.address)
		)
	);
	const steps = candidates.flatMap((spender, i) => {
		const allowance = allowances[i]!;
		if (allowance === 0n) return [];
		const tx: TxRequest = { to: token.address, data: encodeApprove(spender.address, 0n) };
		return [{ spender, amount: describeAllowance(allowance, token.decimals), tx }];
	});

	const outcome: RevokeOutcome = { chain, token, revoked: [] };
	if (request.simulate) {
		outcome.revoked = steps.map(({ spender, amount }) => ({ spender, amount }));
		if (steps.length > 0) {
			outcome.preview = await previewTransactions(
				signer,
				steps.map(({ tx }) => tx)
			);
		}
		return outcome;
	}
	for (const { spender, amount, tx } of steps) {
		const hash = await signer.send(tx, { signal: request.signal }).catch((error: unknown) => {
			throw afterOthers(error, outcome);
		});
		request.onSent?.(hash, spender);
		outcome.revoked.push({ spender, amount, hash, explorer: explorerTxUrl(chain, hash) });
	}
	return outcome;
}

/** "It failed" alone reads as if nothing had been sent, and one of the two was. */
function afterOthers(error: unknown, { revoked }: RevokeOutcome): unknown {
	if (revoked.length === 0) return error;
	const { code, message, details } = explainError(error);
	const sent = revoked.map(({ spender, hash }) => ({ spender: spender.name, txHash: hash }));
	return new FibxError(
		code,
		`${message} Sent before that: ${sent.map((one) => `${one.spender} (${one.txHash})`).join(", ")}.`,
		{ ...details, sent },
		{ cause: error }
	);
}
