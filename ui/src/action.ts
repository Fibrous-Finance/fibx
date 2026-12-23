import { currentImpact, unacceptedImpact, type State } from "./machine.js";
import { formatPercent } from "./quote.js";

/** What the one primary button is for, right now. */
export type Intent =
	| "connect"
	| "check"
	| "simulating"
	| "waiting"
	| "swap-again"
	| "enter-amount"
	| "fix-amount"
	| "fix-slippage"
	| "retry"
	| "insufficient"
	| "quoting"
	| "refresh"
	| "accept-impact"
	| "simulate"
	| "swap";

export type PrimaryAction = {
	intent: Intent;
	label: string;
	enabled: boolean;
	/** Not enabled because a call is out. The button keeps the focus it was pressed with. */
	busy: boolean;
};

export type PrimaryInput = {
	state: State;
	connected: boolean;
	/** The wallet asks its owner, so there is somewhere to look while it waits. */
	asksInWallet: boolean;
	/** Nothing typed yet. */
	blank: boolean;
	/** What is wrong with the text in each field, if anything. */
	amountProblem: string | null;
	slippageProblem: string | null;
	/** The amount exceeds the balance the wallet holds. */
	short: boolean;
	quoting: boolean;
	/** The quote is old and nothing is refreshing it. */
	stale: boolean;
	/** A look at an unresolved swap is out. */
	checking: boolean;
};

const press = (intent: Intent, label: string): PrimaryAction => ({
	intent,
	label,
	enabled: true,
	busy: false,
});
const wait = (intent: Intent, label: string): PrimaryAction => ({
	intent,
	label,
	enabled: false,
	busy: true,
});
const blocked = (intent: Intent, label: string): PrimaryAction => ({
	intent,
	label,
	enabled: false,
	busy: false,
});

/**
 * Pure, and the only source of the button's label and of whether it can be
 * pressed. The order is the safety argument, so it is one sequence of returns:
 *
 * - No wallet outranks everything: nothing else on the card can be acted on. So
 *   does one that ended its session, which shows only once it is asked to sign.
 * - `unknown` outranks every recoverable reading, and its only offer is to look
 *   again. It must never lead back to a swap by itself.
 * - What is in flight is reported as that, before any judgement of the fields.
 * - Text that cannot be sent outranks a quote for the text before it.
 * - A shortfall outranks a ready quote.
 * - A price that is old, or whose impact nobody has accepted, comes before the
 *   two actions that rely on it.
 */
export function primaryAction(input: PrimaryInput): PrimaryAction {
	const { state } = input;
	const isSevered = state.kind === "failed" && state.explained.action === "connect";
	if (!input.connected || isSevered) return press("connect", "Connect wallet");

	switch (state.kind) {
		case "unknown":
			return input.checking ? wait("check", "Checking…") : press("check", "Check again");
		case "simulating":
			return wait("simulating", "Simulating…");
		case "swapping":
			return wait("waiting", input.asksInWallet ? "Approve it in your wallet…" : "Swapping…");
		case "broadcast":
			return wait("waiting", "Confirming…");
		case "confirmed":
		case "reverted":
			return press("swap-again", "Swap again");
		case "editing":
		case "quoted":
		case "simulated":
		case "failed":
	}

	if (input.blank) return blocked("enter-amount", "Enter an amount");
	if (input.amountProblem) return blocked("fix-amount", "Check the amount");
	if (input.slippageProblem) return blocked("fix-slippage", "Check the slippage");
	if (state.kind === "failed") {
		const needsPrice = state.explained.action === "requote";
		return press("retry", needsPrice ? "Get a new quote" : "Try again");
	}
	if (input.short) return blocked("insufficient", `Insufficient ${state.terms.from} balance`);
	if (input.quoting || state.kind === "editing") return wait("quoting", "Fetching quote…");
	if (input.stale) return press("refresh", "Refresh the quote");

	const unaccepted = unacceptedImpact(state);
	if (unaccepted !== null) {
		return press(
			"accept-impact",
			unaccepted === "unknown"
				? "Accept an unknown price impact"
				: `Accept ${formatPercent(unaccepted)} price impact`
		);
	}
	if (state.kind === "quoted") return press("simulate", "Simulate");

	const impact = currentImpact(state);
	if (impact === null) return press("swap", "Swap");
	return press(
		"swap",
		impact === "unknown"
			? "Swap anyway — price impact unknown"
			: `Swap anyway — ${formatPercent(impact)} price impact`
	);
}
