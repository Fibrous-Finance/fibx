import {
	erc20Abi,
	isAddressEqual,
	maxUint256,
	parseEventLogs,
	type Address,
	type Hash,
	type TransactionReceipt,
} from "viem";
import { requireSession } from "../auth/session.js";
import { explorerTxUrl, type ChainConfig } from "../chain/constants.js";
import {
	encodeApprove,
	encodeDeposit,
	encodeWithdraw,
	getAllowance,
	getTokenBalance,
	waitForAllowance,
} from "../chain/erc20.js";
import { waitForSuccess } from "../chain/receipt.js";
import { createSigner, type Signer, type TxRequest } from "../chain/signer.js";
import { previewTransactions, type Preview } from "../chain/simulate.js";
import { resolveVerifiedToken, type Token } from "../fibrous/tokens.js";
import {
	encodeSwapCalldata,
	getRouteAndCallData,
	lessSlippage,
	type RouteAndCallDataResponse,
} from "../fibrous/route.js";
import { DEFAULT_SLIPPAGE } from "../../lib/config.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import { formatAmount, parseAmount } from "../../lib/parseAmount.js";
import { createQueue } from "../../lib/queue.js";
import { plainText } from "../../lib/text.js";
import { validateSlippage } from "../../lib/validation.js";
import {
	assertAcceptableImpact,
	resolvePair,
	valueRoute,
	type Pair,
	type SwapOperation,
	type Valuation,
} from "./pair.js";

/**
 * The one swap flow behind `fibx trade` and the `swap_tokens` tool.
 *
 * The two surfaces used to carry a copy each, and the copies drifted: only one
 * refused a swap from a token to itself, only one bounded slippage, only one
 * estimated gas for a simulated wrap. A surface now parses its input, listens
 * to progress if it draws any, and formats the outcome — nothing else.
 */

export interface SwapRequest {
	amount: string;
	from: string;
	to: string;
	chain: string;
	/** Percent. Bounded here, not only in the tool schema: callers reach this directly. */
	slippage?: number;
	/**
	 * The least the caller agreed to receive, in units of `to` — a quote's
	 * `minReceived`. The swap never signs a lower floor, however long ago the
	 * quote was. Without it the floor is derived from the price at the moment
	 * of the swap, which is not one anybody has seen.
	 */
	minReceived?: string;
	/** Percent of value the swap may lose to a thin pool. 100 accepts anything. */
	maxPriceImpact?: number;
	/** The wallet the caller believes will pay. Another one is refused. */
	wallet?: string;
	simulate?: boolean;
	/** Approve maxUint256 instead of the exact amount. The CLI's `--approve-max` only. */
	approveMax?: boolean;
	/** Checked before each signature. */
	signal?: AbortSignal;
	onProgress?: (event: SwapProgress) => void;
}

export type SwapProgress =
	| { stage: "resolving" }
	| { stage: "routing" }
	| { stage: "routed"; tokenIn: Token; tokenOut: Token; offer: SwapOffer }
	| { stage: "approving" }
	| { stage: "approval-sent"; hash: Hash }
	| { stage: "approved" }
	| { stage: "sending"; operation: SwapOperation; tokenIn: Token; tokenOut: Token };

export type { SwapOperation };

interface SwapCommon extends Valuation {
	operation: SwapOperation;
	chain: ChainConfig;
	tokenIn: Token;
	tokenOut: Token;
	/** As the caller wrote it. */
	amountIn: string;
	/** Human units; the route's expected output for a swap, the input for a wrap. */
	amountOut: string;
	/** Human units; what the transaction reverts below. */
	minReceived: string;
	/** The contract the transaction goes to: the router, or the wrapped native token. */
	router: Address;
}

export interface SwapSimulation extends SwapCommon, Preview {
	simulated: true;
	/** True when the router lacks allowance, so the real swap sends two transactions. */
	requiresApproval: boolean;
	/** False when no endpoint could run the swap itself, for want of that approval. */
	ran: boolean;
}

export interface SwapBroadcast extends SwapCommon {
	simulated: false;
	hash: Hash;
	explorer?: string;
}

export type SwapOutcome = SwapSimulation | SwapBroadcast;

/** What a route gives, for a person to read before anything is signed. */
export interface SwapOffer extends Valuation {
	amountOut: string;
	minReceived: string;
}

/** A route FibX has checked, with the floor it will sign. */
interface Offer extends SwapOffer {
	minimum: bigint;
	tx: TxRequest;
}

/**
 * One swap at a time per wallet. Each approves exactly what it needs, so of two
 * that sell the same token at once, the second approval would replace the first
 * and leave one of them short.
 */
const inTurn = createQueue();

export async function executeSwap(request: SwapRequest): Promise<SwapOutcome> {
	const slippage = validateSlippage(request.slippage ?? DEFAULT_SLIPPAGE);
	const session = requireSession();

	request.onProgress?.({ stage: "resolving" });
	const pair = await resolvePair(request, resolveVerifiedToken);
	const signer = await createSigner(session, pair.chain);
	assertPayer(signer.address, request.wallet);

	const { operation, chain } = pair;
	const run = () =>
		operation === "swap"
			? trade(pair, signer, slippage, request)
			: convert(pair, operation, signer, request);
	return request.simulate ? run() : inTurn(`${chain.name}:${signer.address}`, run);
}

/** The wallet can change between a quote someone read and the swap they agreed to. */
function assertPayer(address: Address, expected: string | undefined): void {
	if (expected === undefined || expected.toLowerCase() === address.toLowerCase()) return;
	throw new FibxError(
		ErrorCode.WALLET_ERROR,
		`${address} signs now, not ${plainText(expected, 60)}. Nothing was signed.`,
		{ walletAddress: address }
	);
}

async function trade(
	pair: Pair,
	signer: Signer,
	slippage: number,
	request: SwapRequest
): Promise<SwapOutcome> {
	const { onProgress, signal } = request;
	const { chain, tokenIn, tokenOut } = pair;
	const router = chain.routerAddress;
	const agreed =
		request.minReceived === undefined
			? 0n
			: parseAmount(request.minReceived, tokenOut.decimals);

	onProgress?.({ stage: "routing" });
	let offer = await getOffer(pair, signer.address, slippage, agreed, request.maxPriceImpact);
	onProgress?.({ stage: "routed", tokenIn, tokenOut, offer });

	const native = tokenIn.address === chain.nativeTokenAddress;
	const requiresApproval = !native && !(await isReady(pair, signer));
	const approval: TxRequest = {
		to: tokenIn.address,
		data: encodeApprove(router, request.approveMax ? maxUint256 : pair.amount),
	};
	const steps = requiresApproval ? [approval, offer.tx] : [offer.tx];

	const common = () => ({
		operation: pair.operation,
		chain,
		tokenIn,
		tokenOut,
		amountIn: pair.amountIn,
		amountOut: offer.amountOut,
		minReceived: offer.minReceived,
		router,
		usdIn: offer.usdIn,
		usdOut: offer.usdOut,
		priceImpact: offer.priceImpact,
	});

	if (request.simulate) {
		const preview = await previewTransactions(signer, steps);
		const ran = preview.gas !== undefined;
		return { ...common(), simulated: true, requiresApproval, ran, ...preview };
	}

	const submit = async (): Promise<SwapBroadcast> => {
		onProgress?.({ stage: "sending", operation: "swap", tokenIn, tokenOut });
		const hash = await signer.send(offer.tx, { signal });
		return { ...common(), simulated: false, hash, explorer: explorerTxUrl(chain, hash) };
	};
	if (!requiresApproval) return submit();

	// What can refuse the swap does so before there is an approval to regret.
	await previewTransactions(signer, steps);
	onProgress?.({ stage: "approving" });
	let approved: Hash;
	try {
		const sent = await signer.send(approval, { signal, what: "Approval" });
		onProgress?.({ stage: "approval-sent", hash: sent });
		({ transactionHash: approved } = await waitForSuccess(chain, sent, "Approval"));
	} catch (error) {
		throw duringApproval(error);
	}

	try {
		// The amount the swap needs, not the amount approved: some tokens store
		// an unlimited approval as a smaller number, which never reaches it.
		await waitForAllowance(
			signer.publicClient,
			tokenIn.address,
			signer.address,
			router,
			pair.amount
		);
		onProgress?.({ stage: "approved" });

		// An approval takes a block, or as long as someone needs to find their
		// phone. The route is re-read, and must still honour the first floor.
		offer = await getOffer(
			pair,
			signer.address,
			slippage,
			offer.minimum,
			request.maxPriceImpact
		);
		return await submit();
	} catch (error) {
		throw afterApproval(error, approved, pair);
	}
}

/** True when the router may already take the amount. Throws when the wallet does not have it. */
async function isReady({ tokenIn, amountIn, amount, chain }: Pair, signer: Signer) {
	const { publicClient, address } = signer;
	const [allowance, held] = await Promise.all([
		getAllowance(publicClient, tokenIn.address, address, chain.routerAddress),
		getTokenBalance(publicClient, tokenIn.address, address),
	]);
	if (held >= amount) return allowance >= amount;
	const holding = formatAmount(held, tokenIn.decimals);
	throw new FibxError(
		ErrorCode.INSUFFICIENT_FUNDS,
		`The wallet has ${holding} ${tokenIn.symbol} on ${chain.name}, and this takes ${amountIn}.`,
		{ held: holding, needed: amountIn }
	);
}

const APPROVAL_STATUS: Partial<Record<ErrorCode, string>> = {
	[ErrorCode.TX_UNCONFIRMED]: "unknown",
	[ErrorCode.TX_REVERTED]: "reverted",
	[ErrorCode.TX_REPLACED]: "replaced",
};

/** The hash in the error is the approval's. Taken for the swap's, the swap is done once it confirms. */
function duringApproval(error: unknown): unknown {
	const { code, message, details } = explainError(error);
	const status = APPROVAL_STATUS[code];
	if (status === undefined) return error;
	return new FibxError(
		code,
		`${message} This is only the approval: the swap after it was not signed.`,
		{ ...details, approval: { txHash: details?.txHash, status } },
		{ cause: error }
	);
}

/** "The swap failed" alone leaves out that the router may now take the amount. */
function afterApproval(error: unknown, txHash: Hash, { tokenIn, chain }: Pair): FibxError {
	const { code, message, details } = explainError(error);
	const flag = chain.name === "base" ? "" : ` --chain ${chain.name}`;
	const note =
		code === ErrorCode.TX_UNCONFIRMED
			? ""
			: ` The approval before it went through (${txHash}), so another try starts from there. ` +
				`To take it back: \`fibx revoke ${tokenIn.address}${flag}\`.`;
	return new FibxError(
		code,
		`${message}${note}`,
		{ ...details, approval: { txHash, status: "confirmed" } },
		{ cause: error }
	);
}

async function getOffer(
	pair: Pair,
	wallet: Address,
	slippage: number,
	agreed: bigint,
	maxPriceImpact: number | undefined
): Promise<Offer> {
	const { chain, tokenIn, tokenOut } = pair;
	const { route, calldata } = await getRouteAndCallData(
		{
			amount: pair.amount.toString(),
			tokenInAddress: tokenIn.address,
			tokenOutAddress: tokenOut.address,
			slippage,
			destination: wallet,
		},
		chain
	);
	const expected = BigInt(route.outputAmount);
	const amountOut = formatAmount(expected, tokenOut.decimals);

	if (expected < agreed) {
		throw new FibxError(
			ErrorCode.PRICE_MOVED,
			`The price moved: this swap now gives ${amountOut} ${tokenOut.symbol}, below the ${formatAmount(agreed, tokenOut.decimals)} agreed to. Get a new quote.`,
			{ amountOut, minReceived: formatAmount(agreed, tokenOut.decimals) }
		);
	}
	const valuation = await valueRoute(pair, amountOut, route);
	assertAcceptableImpact(pair, amountOut, valuation, maxPriceImpact);

	const { amount_out, min_received } = calldata.route;
	const minimum = highest(
		agreed,
		BigInt(min_received),
		// Can be over the quote, and is what the policy measures slippage from.
		lessSlippage(BigInt(amount_out), slippage)
	);
	return {
		...valuation,
		amountOut,
		minReceived: formatAmount(minimum, tokenOut.decimals),
		minimum,
		tx: swapTransaction(pair, calldata, minimum),
	};
}

const highest = (...amounts: bigint[]) => amounts.reduce((a, b) => (a > b ? a : b));

function swapTransaction(
	pair: Pair,
	calldata: RouteAndCallDataResponse["calldata"],
	minimum: bigint
): TxRequest {
	const native = pair.tokenIn.address === pair.chain.nativeTokenAddress;
	return {
		to: pair.chain.routerAddress,
		data: encodeSwapCalldata(calldata, pair.chain, minimum),
		value: native ? pair.amount : 0n,
	};
}

/**
 * What the wallet actually got, read from the tokens' own Transfer events. Null
 * for the native coin, which leaves none.
 */
export function receivedAmount(receipt: TransactionReceipt, tokenOut: Token): string | null {
	const transfers = parseEventLogs({
		abi: erc20Abi,
		eventName: "Transfer",
		logs: receipt.logs,
		args: { to: receipt.from },
	}).filter((log) => isAddressEqual(log.address, tokenOut.address));
	if (transfers.length === 0) return null;
	const total = transfers.reduce((sum, { args }) => sum + args.value, 0n);
	return formatAmount(total, tokenOut.decimals);
}

async function convert(
	pair: Pair,
	operation: "wrap" | "unwrap",
	signer: Signer,
	{ simulate, signal, onProgress }: SwapRequest
): Promise<SwapOutcome> {
	const { chain, tokenIn, tokenOut, amountIn } = pair;
	const router = chain.wrappedNativeAddress;
	const tx: TxRequest =
		operation === "wrap"
			? { to: router, data: encodeDeposit(), value: pair.amount }
			: { to: router, data: encodeWithdraw(pair.amount) };
	const common = {
		operation,
		chain,
		tokenIn,
		tokenOut,
		amountIn,
		amountOut: amountIn,
		minReceived: amountIn,
		router,
		usdIn: null,
		usdOut: null,
		priceImpact: 0,
	};

	if (simulate) {
		return {
			...common,
			simulated: true,
			requiresApproval: false,
			ran: true,
			...(await previewTransactions(signer, [tx])),
		};
	}
	onProgress?.({ stage: "sending", operation, tokenIn, tokenOut });
	const hash = await signer.send(tx, { signal });
	return { ...common, simulated: false, hash, explorer: explorerTxUrl(chain, hash) };
}
