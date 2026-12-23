import { describe, expect, it } from "vitest";
import {
	initialState,
	isInFlight,
	isLocked,
	transition,
	unacceptedImpact,
	type Event,
	type State,
} from "./machine.js";
import type { Explained } from "./errors.js";
import { quote, simulation, swapTx, WALLET } from "./test-utils.js";

const TERMS = { from: "ETH", to: "USDC", amount: "1", slippage: 0.5 };
const TX = swapTx();
const EXPLAINED: Explained = { title: "It failed", severity: "error" };

const arrived = (over = {}): Event => ({ type: "QUOTE_ARRIVED", quote: quote(over), at: 1 });
const simulated = (over = {}): Event => ({
	type: "SIMULATED",
	sim: simulation(over),
	wallet: WALLET,
});

/** The state after these events, each of which has to apply. */
function after(...events: Event[]): State {
	return events.reduce((state, ev) => {
		const next = transition(state, ev);
		if (next === state) throw new Error(`${ev.type} did not apply to ${state.kind}`);
		return next;
	}, initialState(TERMS));
}
const TO_SWAP: Event[] = [arrived(), { type: "SIMULATE" }, simulated(), { type: "SWAP" }];
const SENT: Event[] = [...TO_SWAP, { type: "BROADCAST", tx: TX }];
const LOST = { type: "SWAP_UNKNOWN", tx: TX, reason: "No answer." } satisfies Event;

describe("the way to a swap", () => {
	it("goes through a quote and a simulation, and ends on a receipt", () => {
		const s = after(...SENT, { type: "RECEIPT", tx: TX, status: "confirmed" });
		expect(s.kind).toBe("confirmed");
	});

	// What an approval costs, and whether the swap would fail at all, are known
	// only from the simulation.
	it("cannot skip the simulation", () => {
		const quoted = after(arrived());
		expect(transition(quoted, { type: "SWAP" })).toBe(quoted);
	});

	it.each([
		["a change of terms", { type: "TERMS_CHANGED", terms: { ...TERMS, amount: "2" } }],
		["a new quote", arrived()],
	] satisfies [string, Event][])("starts over from the simulation after %s", (_what, ev) => {
		const s = after(arrived(), { type: "SIMULATE" }, simulated(), ev);
		expect(transition(s, { type: "SWAP" })).toBe(s);
	});

	it("takes the listed symbols from the quote, which is how balances are keyed", () => {
		const s = transition(initialState({ ...TERMS, from: "eth", to: "usdc" }), arrived());
		expect(s.terms).toMatchObject({ from: "ETH", to: "USDC" });
	});
});

describe("a high price impact", () => {
	const HIGH = { priceImpact: 17.21 };

	it("stops both steps until it is accepted", () => {
		const quoted = after(arrived(HIGH));
		expect(unacceptedImpact(quoted)).toBe(17.21);
		expect(transition(quoted, { type: "SIMULATE" })).toBe(quoted);

		const surprised = after(arrived(), { type: "SIMULATE" }, simulated(HIGH));
		expect(transition(surprised, { type: "SWAP" })).toBe(surprised);
	});

	it.each([
		["the same", 17.21, 17.21, true],
		["a smaller one", 17.21, 9, true],
		["one that rounds to the same limit", 17.21, 17.9, true],
		["a larger one", 17.21, 18.1, false],
		["one that is not known", 17.21, null, false],
		["a known one, after an unknown", null, 60, false],
	])("covers %s once accepted, or asks again", (_what, accepted, next, covered) => {
		const s = after(
			arrived({ priceImpact: accepted }),
			{ type: "IMPACT_ACCEPTED" },
			arrived({ priceImpact: next })
		);
		expect(unacceptedImpact(s) === null).toBe(covered);
	});

	it("is forgotten with the terms it was accepted for", () => {
		const s = after(
			arrived(HIGH),
			{ type: "IMPACT_ACCEPTED" },
			{ type: "TERMS_CHANGED", terms: TERMS },
			arrived(HIGH)
		);
		expect(unacceptedImpact(s)).toBe(17.21);
	});

	it("is not asked about for a wrap, which is one for one", () => {
		const wrap = {
			input: "1 ETH",
			output: "1 WETH",
			rate: "1 ETH = 1 WETH",
			chain: "base",
			operation: "wrap" as const,
		};
		const s = after({ type: "QUOTE_ARRIVED", quote: wrap, at: 1 });
		expect(unacceptedImpact(s)).toBeNull();
	});
});

describe("locking", () => {
	it("holds the card while a call is out, and only the form once it is lost", () => {
		for (const length of [2, 4, 5]) {
			const s = after(...SENT.slice(0, length));
			expect([isInFlight(s), isLocked(s)]).toEqual([true, true]);
		}
		const unknown = after(...TO_SWAP, LOST);
		expect([isInFlight(unknown), isLocked(unknown)]).toEqual([false, true]);
	});

	// A new quote or a second simulation would arm Swap again, on a transaction
	// that may still land.
	it("lets nothing on the form out of an unresolved swap", () => {
		const unknown = after(...TO_SWAP, LOST);
		for (const ev of [
			{ type: "TERMS_CHANGED", terms: TERMS },
			arrived(),
			{ type: "QUOTE_FAILED", explained: EXPLAINED },
			{ type: "SIMULATE" },
			{ type: "SWAP" },
			{ type: "CALL_FAILED", explained: EXPLAINED },
			{ type: "BROADCAST", tx: TX },
		] satisfies Event[]) {
			expect(transition(unknown, ev)).toBe(unknown);
		}
	});

	// The form may be on another swap by the time an answer comes.
	it.each([
		["a receipt", { type: "RECEIPT", tx: TX, status: "confirmed" }, "confirmed"],
		["what a look found", { type: "CHECKED", tx: TX, note: "Pending." }, "unknown"],
		[
			"proof that it was not sent",
			{ type: "NEVER_SENT", tx: TX, explained: EXPLAINED },
			"failed",
		],
	] satisfies [string, Event, string][])(
		"takes %s for its own attempt only",
		(_what, ev, next) => {
			const unknown = after(...TO_SWAP, LOST);
			const other = { ...ev, tx: swapTx({ pressedAt: 2 }) };
			expect(transition(unknown, other)).toBe(unknown);
			const s = transition(unknown, ev);
			expect(s).not.toBe(unknown);
			expect(s.kind).toBe(next);
		}
	);

	it("keeps a hash that a look has found", () => {
		const unknown = after(...TO_SWAP, { ...LOST, tx: swapTx({ hash: undefined }) });
		const s = transition(unknown, { type: "CHECKED", tx: TX, note: "Pending." });
		expect(s).toMatchObject({ kind: "unknown", tx: { hash: "0xabc" }, note: "Pending." });
	});

	it("leaves a settled swap only for a new start", () => {
		const done = after(...SENT, { type: "RECEIPT", tx: TX, status: "reverted" });
		expect(transition(done, { type: "SIMULATE" })).toBe(done);
		expect(transition(done, { type: "TERMS_CHANGED", terms: TERMS }).kind).toBe("editing");
	});
});

describe("failing", () => {
	it("keeps the quote, so that the form still draws and can try it again", () => {
		const s = after(
			arrived(),
			{ type: "SIMULATE" },
			{ type: "CALL_FAILED", explained: EXPLAINED }
		);
		expect(s).toMatchObject({ kind: "failed", explained: EXPLAINED });
		expect(transition(s, { type: "SIMULATE" }).kind).toBe("simulating");
	});

	it("follows a swap that a simulation found already sent, or lost", () => {
		const simulating = after(arrived(), { type: "SIMULATE" });
		expect(transition(simulating, { type: "BROADCAST", tx: TX }).kind).toBe("broadcast");
		expect(isLocked(transition(simulating, LOST))).toBe(true);
	});
});
