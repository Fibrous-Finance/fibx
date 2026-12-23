import { describe, expect, it } from "vitest";
import { primaryAction, type PrimaryInput } from "./action.js";
import type { Explained } from "./errors.js";
import type { State } from "./machine.js";
import { quote, simulation, swapTx, WALLET } from "./test-utils.js";

const terms = { from: "ETH", to: "USDC", amount: "1", slippage: 0.5 };
const offer = { quote: quote(), quotedAt: 0, acceptedImpact: null };
const tx = swapTx();
const QUOTED: State = { kind: "quoted", terms, offer };
const passed = { terms, offer, sim: simulation(), wallet: WALLET };
const SIMULATED: State = { kind: "simulated", ...passed };
const UNKNOWN: State = { kind: "unknown", terms, offer, tx };

/** Connected, funded and idle, so that a case names only what it varies. */
const on = (state: State, over: Partial<PrimaryInput> = {}) =>
	primaryAction({
		state,
		connected: true,
		asksInWallet: true,
		blank: false,
		amountProblem: null,
		slippageProblem: null,
		short: false,
		quoting: false,
		stale: false,
		checking: false,
		...over,
	});
function act(state: State, over?: Partial<PrimaryInput>) {
	const { intent, enabled, busy } = on(state, over);
	return `${intent} ${enabled ? "press" : busy ? "wait" : "blocked"}`;
}

describe("primaryAction", () => {
	it("offers a simulation on a quote, and a swap on a simulation", () => {
		expect(act(QUOTED)).toBe("simulate press");
		expect(act(SIMULATED)).toBe("swap press");
	});

	it("asks for a wallet before anything else", () => {
		expect(act(QUOTED, { connected: false, short: true })).toBe("connect press");
		expect(act(UNKNOWN, { connected: false })).toBe("connect press");
	});

	// Over WalletConnect the session file outlives the wallet's side of it.
	it("asks for one again when it turned out to have ended its session", () => {
		const explained: Explained = { title: "Gone", severity: "error", action: "connect" };
		const failed: State = { kind: "failed", terms, offer, explained };
		expect(act(failed)).toBe("connect press");
	});

	// Whatever else is true, an unresolved swap only ever offers to look.
	it("offers nothing but a look while a swap is unresolved", () => {
		for (const over of [
			{},
			{ short: true },
			{ blank: true },
			{ quoting: true },
			{ stale: true },
			{ slippageProblem: "No." },
		]) {
			expect(act(UNKNOWN, over)).toBe("check press");
		}
		expect(act(UNKNOWN, { checking: true })).toBe("check wait");
	});

	it("waits, and keeps the focus, while a call is out", () => {
		expect(act({ kind: "simulating", terms, offer })).toBe("simulating wait");
		expect(act({ kind: "swapping", ...passed })).toBe("waiting wait");
		expect(act({ kind: "broadcast", terms, offer, tx })).toBe("waiting wait");
		expect(act(QUOTED, { quoting: true })).toBe("quoting wait");
	});

	it("says where the wait is", () => {
		const swapping: State = { kind: "swapping", ...passed };
		expect(on(swapping).label).toBe("Approve it in your wallet…");
		expect(on(swapping, { asksInWallet: false }).label).toBe("Swapping…");
	});

	it("offers another swap once one has settled, either way", () => {
		expect(act({ kind: "confirmed", terms, offer, tx })).toBe("swap-again press");
		expect(act({ kind: "reverted", terms, offer, tx })).toBe("swap-again press");
	});

	// Text that cannot be sent makes the quote for the text before it no answer.
	it.each([
		["blank", { blank: true }, "enter-amount"],
		["an unreadable amount", { amountProblem: "No." }, "fix-amount"],
		["a refused slippage", { slippageProblem: "No." }, "fix-slippage"],
		["a shortfall", { short: true }, "insufficient"],
	])("blocks both steps on %s", (_what, over, intent) => {
		expect(act(QUOTED, over)).toBe(`${intent} blocked`);
		expect(act(SIMULATED, over)).toBe(`${intent} blocked`);
	});

	it("does not offer another try on a slippage it refuses", () => {
		const failed: State = {
			kind: "failed",
			terms,
			offer,
			explained: { title: "It failed", severity: "error" },
		};
		expect(act(failed)).toBe("retry press");
		expect(act(failed, { slippageProblem: "No." })).toBe("fix-slippage blocked");
	});

	it("puts an old price before both steps", () => {
		expect(act(QUOTED, { stale: true })).toBe("refresh press");
		expect(act(SIMULATED, { stale: true })).toBe("refresh press");
	});

	it("puts an impact nobody has accepted before both steps", () => {
		const high = { ...offer, quote: quote({ priceImpact: 17.21 }) };
		const sim = simulation({ priceImpact: 17.21 });
		expect(act({ kind: "quoted", terms, offer: high })).toBe("accept-impact press");
		expect(act({ kind: "simulated", ...passed, offer: high, sim })).toBe("accept-impact press");
		const accepted = { ...high, acceptedImpact: 17.21 };
		expect(act({ kind: "simulated", ...passed, offer: accepted, sim })).toBe("swap press");
	});
});
