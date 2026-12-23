import type { Explained } from "./errors.js";
import {
	highImpact,
	impactLimit,
	impactOf,
	readImpact,
	withListedSymbols,
	type HighImpact,
	type QuoteResult,
} from "./quote.js";
import type { Operation, SimulateResult, Terms } from "./types.js";

/** A price, when it was given, and the loss someone has agreed to at these terms. */
export type Offer = {
	quote: QuoteResult;
	/** Epoch ms. */
	quotedAt: number;
	acceptedImpact: HighImpact | null;
};

/** What a swap gives, where that is known. The server's record has only what it took. */
export type Amounts = { amountIn: string; tokenIn: string; amountOut?: string; tokenOut?: string };

/** A swap that was sent, or may have been. */
export type Tx = {
	/** When its button was pressed, epoch ms. Also what tells one attempt from another. */
	pressedAt: number;
	/** Null when nobody can say which. Unresolved, it then holds the form for all of them. */
	wallet: string | null;
	chain: string;
	operation: Operation;
	amounts: Amounts;
	/** Absent when nobody knows whether there is one. */
	hash?: string;
	explorer?: string;
	/** What the wallet held of the token it sells, before. */
	heldBefore?: string;
	/**
	 * Set when the hash came with an error. The server then never got past the
	 * transaction it names: one to this contract is the swap, and one to any
	 * other is the approval before it.
	 */
	swapGoesTo?: string;
	/** An earlier call for exactly this sent it. Its answer had been lost until now. */
	isEarlier?: boolean;
	/** Its line in the server's record, once that is found: when it was written, ISO. */
	recordedAt?: string;
};

/** Why a swap was not sent. */
type Refusal = {
	explained: Explained;
	/** The approval before it, which had gone through. */
	approval?: string;
};

export type State =
	| { kind: "editing"; terms: Terms; offer: null }
	| { kind: "quoted" | "simulating"; terms: Terms; offer: Offer }
	| {
			kind: "simulated" | "swapping";
			terms: Terms;
			offer: Offer;
			sim: SimulateResult;
			/** The one it was simulated for. It says nothing about another. */
			wallet: string;
	  }
	| { kind: "broadcast" | "confirmed" | "reverted"; terms: Terms; offer: Offer | null; tx: Tx }
	| {
			/** Sent or not, landed or not: nobody here can say. */
			kind: "unknown";
			terms: Terms;
			offer: Offer | null;
			tx: Tx;
			/** What was said instead of an answer. */
			reason?: string;
			/** What the last look at it found. */
			note?: string;
	  }
	| ({ kind: "failed"; terms: Terms; offer: Offer | null } & Refusal);

export type Event =
	| { type: "TERMS_CHANGED"; terms: Terms }
	| { type: "QUOTE_ARRIVED"; quote: QuoteResult; at: number }
	| { type: "QUOTE_FAILED"; explained: Explained }
	| { type: "IMPACT_ACCEPTED" }
	| { type: "SIMULATE" }
	| { type: "SIMULATED"; sim: SimulateResult; wallet: string }
	| { type: "SWAP" }
	/*
	 * The next three answer a swap, and a simulation too: the server gives it the
	 * result of an earlier call for the same swap, when that one was cut off.
	 */
	| { type: "BROADCAST"; tx: Tx }
	| ({ type: "CALL_FAILED" } & Refusal)
	| { type: "SWAP_UNKNOWN"; tx: Tx; reason: string }
	| { type: "POLL_EXPIRED"; note: string }
	/** A look at an unresolved swap, with whatever it added to `tx`. */
	| { type: "CHECKED"; tx: Tx; note: string }
	| { type: "RECEIPT"; tx: Tx; status: "confirmed" | "reverted" }
	/** Only the approval went out. */
	| ({ type: "NEVER_SENT"; tx: Tx } & Refusal)
	/** To another wallet or chain, and the form as it stands there. */
	| { type: "MOVED"; to: State };

export function initialState(terms: Terms): State {
	return { kind: "editing", terms, offer: null };
}

/** A call is out that the rest of the card has to wait for. */
export function isInFlight(s: State): boolean {
	return s.kind === "simulating" || s.kind === "swapping" || s.kind === "broadcast";
}

/**
 * The form cannot be used. `unknown` stays this way until a receipt settles it:
 * a transaction that may still land has no safe retry, and a new quote or a
 * second simulate would quietly arm Swap again.
 */
export function isLocked(s: State): boolean {
	return isInFlight(s) || s.kind === "unknown";
}

/**
 * The impact the current numbers have, when it is worth stopping for. Once a
 * simulation has run its number counts, because it is the later one.
 */
export function currentImpact(s: State): HighImpact | null {
	if (!s.offer) return null;
	return highImpact("sim" in s ? readImpact(s.sim.priceImpact) : impactOf(s.offer.quote));
}

/** The impact a click still has to name before anything is simulated or sent. */
export function unacceptedImpact(s: State): HighImpact | null {
	const impact = currentImpact(s);
	const accepted = s.offer?.acceptedImpact ?? null;
	if (impact === null || impact === accepted) return null;
	// Agreeing to 17% covers 16%. It does not cover not knowing, or the reverse.
	const covered =
		typeof impact === "number" &&
		typeof accepted === "number" &&
		impactLimit(impact) <= impactLimit(accepted);
	return covered ? null : impact;
}

/**
 * Pure. Returns the same object when an event does not apply, so a caller can
 * tell that it did not, and must not go on to do what the event stood for.
 */
export function transition(s: State, ev: Event): State {
	switch (s.kind) {
		case "simulating":
			return ev.type === "SIMULATED"
				? { ...s, kind: "simulated", sim: ev.sim, wallet: ev.wallet }
				: (answered(s, ev) ?? s);
		case "swapping":
			return answered(s, ev) ?? s;
		case "broadcast":
			switch (ev.type) {
				case "RECEIPT":
					return { ...s, kind: ev.status, tx: ev.tx };
				case "POLL_EXPIRED":
					return { ...s, kind: "unknown", note: ev.note };
				default:
					return s;
			}
		case "unknown": {
			const { terms, offer } = s;
			if (ev.type === "MOVED") return ev.to;
			// An answer can arrive after the card has moved on to another swap.
			if (!("tx" in ev) || ev.tx.pressedAt !== s.tx.pressedAt) return s;
			switch (ev.type) {
				case "RECEIPT":
					return { kind: ev.status, terms, offer, tx: ev.tx };
				case "CHECKED":
					return { ...s, tx: ev.tx, note: ev.note };
				case "NEVER_SENT":
					return failed(s, ev);
				default:
					return s;
			}
		}
		case "confirmed":
		case "reverted":
			// Settled. Only a new start leaves it.
			if (ev.type === "TERMS_CHANGED") return initialState(ev.terms);
			return ev.type === "MOVED" ? ev.to : s;
		case "editing":
		case "quoted":
		case "simulated":
		case "failed":
	}

	switch (ev.type) {
		case "TERMS_CHANGED":
			return initialState(ev.terms);
		case "MOVED":
			return ev.to;
		case "QUOTE_ARRIVED": {
			const { quote, at: quotedAt } = ev;
			return {
				kind: "quoted",
				terms: withListedSymbols(s.terms, quote),
				// What was agreed to for these terms still stands: only a change of
				// terms, or a larger impact, asks again.
				offer: { quote, quotedAt, acceptedImpact: s.offer?.acceptedImpact ?? null },
			};
		}
		case "QUOTE_FAILED":
			return failed({ terms: s.terms, offer: null }, ev);
		case "IMPACT_ACCEPTED": {
			const acceptedImpact = unacceptedImpact(s);
			if (acceptedImpact === null || (s.kind !== "quoted" && s.kind !== "simulated")) {
				return s;
			}
			return { ...s, offer: { ...s.offer, acceptedImpact } };
		}
		case "SIMULATE":
			if ((s.kind !== "quoted" && s.kind !== "failed") || !s.offer) return s;
			if (unacceptedImpact(s) !== null) return s;
			return { kind: "simulating", terms: s.terms, offer: s.offer };
		case "SWAP":
			// Only on a simulation that passed for exactly these terms.
			if (s.kind !== "simulated" || unacceptedImpact(s) !== null) return s;
			return { ...s, kind: "swapping" };
		default:
			return s;
	}
}

/** Where an answer from swap_tokens leads. Undefined for any other event. */
function answered(at: { terms: Terms; offer: Offer }, ev: Event): State | undefined {
	const { terms, offer } = at;
	switch (ev.type) {
		case "BROADCAST":
			return { kind: "broadcast", terms, offer, tx: ev.tx };
		case "SWAP_UNKNOWN":
			return { kind: "unknown", terms, offer, tx: ev.tx, reason: ev.reason };
		case "CALL_FAILED":
			return failed(at, ev);
		default:
			return undefined;
	}
}

function failed(
	{ terms, offer }: { terms: Terms; offer: Offer | null },
	{ explained, approval }: Refusal
): State {
	return { kind: "failed", terms, offer, explained, approval };
}
