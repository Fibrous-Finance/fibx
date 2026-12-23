import type { Hash } from "viem";
import { requireSession } from "../auth/session.js";
import { explorerTxUrl, getChainConfig, type ChainConfig } from "../chain/constants.js";
import { createSigner, type Signer } from "../chain/signer.js";
import type { Preview } from "../chain/simulate.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { formatAmount } from "../../lib/parseAmount.js";
import { createQueue } from "../../lib/queue.js";
import { validateAmount } from "../../lib/validation.js";
import {
	broadcast,
	healthFactorAt,
	STEP_LABEL,
	type BroadcastProgress,
	type LandedStep,
} from "./broadcast.js";
import { isMax, planAave, readMarket, type AaveAction } from "./plan.js";
import { preflight, warningFor } from "./preflight.js";

/**
 * The one Aave flow behind `fibx aave` and the `aave_action` tool.
 *
 * Whatever can say no is asked before the first signature, about every
 * transaction the request takes: the balances, Aave's own rules, the signing
 * policy, the health factor. The flow used to wrap and approve first and learn
 * last that the market was full, with the ETH already turned into WETH.
 */

export { STEP_LABEL, type AaveAction };

export interface AaveRequest {
	action: AaveAction;
	/** Token units. "max" (or "-1") repays or withdraws all of it. */
	amount: string;
	/** Symbol or address, from Aave's own list. ETH is wrapped going in and unwrapped coming out. */
	token: string;
	simulate?: boolean;
	/** Lets a borrow or a withdrawal leave the health factor under 1.1. */
	acceptRisk?: boolean;
	/** Checked before each signature. */
	signal?: AbortSignal;
	onProgress?: (event: AaveProgress) => void;
}

export type AaveProgress = { stage: "reading" } | { stage: "checking" } | BroadcastProgress;

interface AaveCommon {
	action: AaveAction;
	chain: ChainConfig;
	/** The market's own token: WETH, also when the caller said ETH. */
	symbol: string;
	/** Token units that moved, or would. */
	amount: string;
	/** Null without debt. */
	healthFactorBefore: number | null;
	healthFactorAfter: number | null;
	/** ETH turned into WETH to pay for it. */
	wrapped?: string;
	/** WETH turned into ETH afterwards. */
	unwrapped?: string;
	/** Set when a borrow or a withdrawal ends close to liquidation. */
	warning?: string;
}

export interface AaveSimulation extends AaveCommon, Preview {
	simulated: true;
	/** What would be signed, in order. */
	steps: Pick<LandedStep, "step">[];
}

export interface AaveBroadcast extends AaveCommon {
	simulated: false;
	/** The action's own transaction. `steps` has the others as well. */
	hash: Hash;
	explorer?: string;
	steps: LandedStep[];
	/** Set when a wrap for a repayment left some WETH over. */
	note?: string;
}

export type AaveOutcome = AaveSimulation | AaveBroadcast;

/**
 * Throws on an amount this action can never take, whatever the wallet holds.
 * The CLI asks as well, while it reads the command line: a mistyped one has an
 * exit code of its own.
 */
export function validateAaveAmount(action: AaveAction, amount: string): void {
	if (!isMax(amount)) {
		validateAmount(amount);
		return;
	}
	if (action === "supply" || action === "borrow") {
		throw new FibxError(
			ErrorCode.INVALID_AMOUNT,
			`"max" works for repay and withdraw. Give an amount to ${action}.`
		);
	}
}

export async function executeAave(request: AaveRequest): Promise<AaveOutcome> {
	validateAaveAmount(request.action, request.amount);
	const session = requireSession();
	const signer = await createSigner(session, getChainConfig("base"));
	const work = () => run(signer, request);
	return request.simulate ? work() : inTurn(signer.address, work);
}

/**
 * Two borrows at once would each read the position before the other landed, and
 * pass a health factor check that together they fail.
 */
const inTurn = createQueue();

async function run(signer: Signer, request: AaveRequest): Promise<AaveOutcome> {
	const { action, onProgress } = request;
	const { chain } = signer;

	onProgress?.({ stage: "reading" });
	const market = await readMarket(signer, request.token);
	const plan = planAave(request, market, signer);

	onProgress?.({ stage: "checking" });
	const { healthFactor, ...preview } = await preflight(signer, request, market, plan);

	const units = (amount: bigint) => formatAmount(amount, market.decimals);
	const common = {
		action,
		chain,
		symbol: market.symbol,
		healthFactorBefore: market.account.healthFactor,
		...(plan.wrap > 0n ? { wrapped: units(plan.wrap) } : {}),
	};
	const unwraps = plan.steps.some(({ step }) => step === "unwrap");

	if (request.simulate) {
		return {
			...common,
			simulated: true,
			amount: units(plan.amount),
			...(unwraps ? { unwrapped: units(plan.amount) } : {}),
			healthFactorAfter: healthFactor,
			warning: warningFor(action, market, healthFactor),
			steps: plan.steps.map(({ step }) => ({ step })),
			...preview,
		};
	}

	const { steps, hash, block, moved } = await broadcast(signer, action, market, plan, request);
	const healthFactorAfter = await healthFactorAt(signer, block, healthFactor);
	// The pool takes what is owed and no more. Of ETH wrapped for it, the rest is still WETH.
	const leftover = action === "repay" && plan.wrap > 0n ? plan.amount - moved : 0n;
	return {
		...common,
		simulated: false,
		amount: units(moved),
		...(unwraps ? { unwrapped: units(moved) } : {}),
		healthFactorAfter,
		warning: warningFor(action, market, healthFactorAfter),
		...(leftover > 0n
			? {
					note: `${units(leftover)} ${market.symbol} was wrapped to allow for interest and not needed. It is in the wallet as ${market.symbol}.`,
				}
			: {}),
		steps,
		hash,
		explorer: explorerTxUrl(chain, hash),
	};
}
