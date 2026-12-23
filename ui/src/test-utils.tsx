import { options, render, type ComponentChild } from "preact";
import type { App } from "@modelcontextprotocol/ext-apps";
import { vi } from "vitest";
import { FibxApp } from "./app.js";
import { CHAINS } from "./chains.js";
import type { Tx } from "./machine.js";
import type { Quote, QuoteResult } from "./quote.js";
import type {
	AuthStatus,
	BroadcastResult,
	Signed,
	SimulateResult,
	Snapshot,
	TxStatusResult,
} from "./types.js";

// Preact runs effects a frame after it draws, from one queue for the whole
// module. By the real clock, a busy machine carries one test's effects over into
// the next, and that one's then wait behind them.
options.requestAnimationFrame = queueMicrotask;

/**
 * Mount a vnode into a container under happy-dom and hand back the few things a
 * component test needs. No testing library: a query selector and a dispatched
 * event are enough.
 */
export function mount(vnode: ComponentChild) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	render(vnode, container);

	const q = <T extends Element = HTMLElement>(selector: string): T => {
		const el = container.querySelector<T>(selector);
		if (!el) throw new Error(`no element matches ${selector}`);
		return el;
	};

	return {
		container,
		q,
		text: () => container.textContent ?? "",
		rerender(next: ComponentChild) {
			render(next, container);
		},
		click(selector: string) {
			q<HTMLElement>(selector).click();
		},
		type(selector: string, value: string) {
			const el = q<HTMLInputElement>(selector);
			el.value = value;
			el.dispatchEvent(new Event("input", { bubbles: true }));
		},
		choose(selector: string, value: string) {
			const el = q<HTMLSelectElement>(selector);
			el.value = value;
			el.dispatchEvent(new Event("change", { bubbles: true }));
		},
		async flush() {
			// Let effects and resolved promises settle.
			await new Promise((r) => setTimeout(r, 0));
			await new Promise((r) => setTimeout(r, 0));
		},
		unmount() {
			render(null, container);
			container.remove();
		},
	};
}

/** A tool that ran and failed, as asTool answers it. */
class Failure {
	constructor(readonly body: Record<string, unknown>) {}
}
export const fail = (code: string, error: string, details?: Record<string, unknown>) =>
	new Failure({ success: false, code, error, details, rawMessage: error });

/** The answer to an earlier call, as asWriteTool hands it to the next one. */
class Earlier {
	constructor(readonly answer: unknown) {}
}
export const earlier = (answer: unknown) => new Earlier(answer);

type Answer = unknown | ((args: Record<string, unknown>) => unknown);

/**
 * A fake `App` whose callServerTool answers from a table and records its calls.
 *
 * An answer is the tool's JSON, a function of the arguments, or a `fail(…)`. An
 * Error is a failure from before the handler, which carries no code; one that is
 * thrown is the call itself failing, as on a timeout.
 */
export function fakeApp(answers: Record<string, Answer>) {
	const calls: { name: string; args: Record<string, unknown> }[] = [];
	const contexts: string[] = [];
	const text = (body: string, isError = false, ahead: string[] = []) => ({
		content: [...ahead, body].map((text) => ({ type: "text", text })),
		...(isError ? { isError } : {}),
	});
	const app = {
		calls,
		contexts,
		async callServerTool({
			name,
			arguments: args = {},
		}: {
			name: string;
			arguments?: Record<string, unknown>;
		}) {
			calls.push({ name, args });
			if (!(name in answers)) return text(`MCP error -32602: Tool ${name} not found`, true);
			const answer = answers[name];
			let body = await (typeof answer === "function" ? answer(args) : answer);
			const ahead: string[] = [];
			if (body instanceof Earlier) {
				ahead.push("Nothing was sent now. An earlier call for exactly this was cut off.");
				body = body.answer;
			}
			if (body instanceof Failure) return text(JSON.stringify(body.body), true, ahead);
			if (body instanceof Error) return text(body.message, true);
			return text(JSON.stringify(body), false, ahead);
		},
		async updateModelContext({ content }: { content: { text: string }[] }) {
			contexts.push(content[0]!.text);
			return {};
		},
		async openLink() {
			return {};
		},
		getHostContext() {
			return undefined;
		},
	};
	return app as unknown as App & { calls: typeof calls; contexts: typeof contexts };
}

// --------------------------------------------------------------- what tools say

export const WALLET = "0x0363000000000000000000000000000000003d44";
export const ROUTER = "0x274602a953847d807231d2370072f5f4e4594b44";

export function auth(over: Partial<AuthStatus> = {}): AuthStatus {
	return {
		authenticated: true,
		sessionExpired: false,
		walletAddress: WALLET,
		sessionType: "walletconnect",
		chain: "base",
		requiresApprovalPerTransaction: true,
		fibrousStatus: "ok",
		...over,
	};
}
export const NO_WALLET = auth({ authenticated: false, walletAddress: null, sessionType: null });

/** 2450 out for each one in, whatever the pair: the numbers only have to be told apart. */
export function quote(over: Partial<Quote> = {}): QuoteResult {
	const inputAmount = over.inputAmount ?? "1";
	const outputAmount = over.outputAmount ?? String(Number(inputAmount) * 2450);
	const q: Quote = {
		fromToken: "ETH",
		toToken: "USDC",
		inputAmount,
		outputAmount,
		minReceived: String(Number(outputAmount) * 0.995),
		slippage: 0.5,
		usdIn: 2450,
		usdOut: 2445,
		priceImpact: 0.2,
		route: [{ protocol: 1, displayName: "Hydrex", pool: "0xp" }],
		routerAddress: ROUTER,
		chain: "base",
		...over,
	};
	return {
		input: `${q.inputAmount} ${q.fromToken}`,
		output: `~${q.outputAmount} ${q.toToken}`,
		rate: `1 ${q.fromToken} ≈ 2450 ${q.toToken}`,
		chain: q.chain,
		slippage: `${q.slippage}%`,
		router: q.routerAddress,
		quote: q,
	};
}

/** get_quote as the server answers it: for the terms it was asked about. */
export const quoteAsked = (args: Record<string, unknown>) =>
	quote({
		fromToken: String(args.from_token),
		toToken: String(args.to_token),
		inputAmount: String(args.amount),
		slippage: Number(args.slippage),
		chain: String(args.chain),
	});

export function simulation(over: Partial<SimulateResult> = {}): SimulateResult {
	return {
		success: true,
		mode: "SIMULATION (no TX sent)",
		operation: "swap",
		amountIn: "1",
		amountOut: "2450",
		minReceived: "2437.75",
		tokenIn: "ETH",
		tokenOut: "USDC",
		router: ROUTER,
		chain: "base",
		requiresApproval: false,
		priceImpact: 0.2,
		...over,
	};
}

/** get_tx_status, for a transaction to the router unless told otherwise. */
export function txStatus(
	status: TxStatusResult["status"],
	hash = "0xhash0000001",
	to: string = ROUTER
): TxStatusResult {
	const about = { hash, chain: "base" };
	if (status === "not_found") return { ...about, status };
	const sides = { from: WALLET, to };
	if (status === "pending") return { ...about, status, ...sides };
	return { ...about, status, ...sides, blockNumber: "7", gasUsed: "198000" };
}

export function broadcast(over: Partial<BroadcastResult> = {}): BroadcastResult {
	const {
		success: _success,
		mode: _mode,
		requiresApproval: _r,
		priceImpact: _p,
		...swap
	} = simulation();
	return { ...swap, txHash: "0xhash0000001", explorer: "https://x/tx/0xhash0000001", ...over };
}

/** A line of the server's record: a swap of 1 ETH, signed a second from now unless told otherwise. */
export function signed(over: Partial<Signed> = {}): Signed {
	return {
		at: new Date(Date.now() + 1000).toISOString(),
		chain: "base",
		action: "swap",
		amount: "1",
		token: "ETH",
		txHash: "0xfound0001",
		explorer: "https://x/tx/0xfound0001",
		...over,
	};
}

/** A swap that was sent, as the card remembers it. */
export function swapTx(over: Partial<Tx> = {}): Tx {
	return {
		pressedAt: 1,
		wallet: WALLET,
		chain: "base",
		operation: "swap",
		amounts: { amountIn: "1", amountOut: "2450", tokenIn: "ETH", tokenOut: "USDC" },
		hash: "0xabc",
		...over,
	};
}

/** open_fibx's answer, taken just now: a connected wallet and a quote for 1 ETH. */
export function snapshot(over: Partial<Snapshot> = {}): Snapshot {
	return {
		asOf: new Date().toISOString(),
		chain: "base",
		auth: auth(),
		balances: { ETH: "10", USDC: "5000" },
		policy: { state: "absent", path: "/p", message: "No signing policy is set." },
		terms: { from: "ETH", to: "USDC", amount: "1", slippage: 0.5 },
		quote: quote(),
		quoteError: null,
		...over,
	};
}

// ----------------------------------------------------------------- the whole app

const HEALTHY: Record<string, Answer> = {
	get_balance: ({ chain }: Record<string, unknown>) => ({
		balances: { [CHAINS[String(chain)]!.native.symbol]: "10", USDC: "5000" },
	}),
	get_policy: { state: "absent", path: "/p", message: "No signing policy is set." },
	get_quote: quoteAsked,
	swap_tokens: ({ simulate }: Record<string, unknown>) => (simulate ? simulation() : broadcast()),
	get_tx_status: txStatus("confirmed"),
	get_activity: { count: 0, transactions: [] },
	list_tokens: {
		chain: "base",
		tokens: ["ETH", "USDC", "DAI", "WETH"].map((symbol, i) => ({
			symbol,
			name: `${symbol} token`,
			address: `0x${i}`,
			decimals: 18,
		})),
	},
};

/**
 * The app on a snapshot, against a server that is well unless `answers` says
 * otherwise. The clock is fake; `after` moves it, and lets what is due happen.
 */
export async function openApp(from: Partial<Snapshot> = {}, answers: Record<string, Answer> = {}) {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
	const opened = snapshot(from);
	const app = fakeApp({
		...HEALTHY,
		get_auth_status: ({ chain }: Record<string, unknown>) => ({ ...opened.auth, chain }),
		...answers,
	});
	const m = mount(<FibxApp app={app} snapshot={opened} />);
	const after = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
	const primary = () => m.q<HTMLButtonElement>("button[data-action=primary]");
	await after();
	return {
		...m,
		app,
		after,
		primary,
		intent: () => primary().dataset.intent,
		/** The primary button takes a press: neither disabled nor waiting. */
		isArmed: () => !primary().disabled && primary().getAttribute("aria-disabled") !== "true",
		async press(selector = "button[data-action=primary]") {
			m.click(selector);
			await after();
		},
		/**
		 * Holds Enter: the press, and then what an OS repeats until it is let go. A
		 * browser makes a click of each one that nothing prevents.
		 */
		async holdEnter(ms: number) {
			for (let held = 0; held < ms; held += 33) {
				const on = document.activeElement as HTMLElement;
				const init = { key: "Enter", repeat: held > 0, bubbles: true, cancelable: true };
				if (on.dispatchEvent(new KeyboardEvent("keydown", init))) on.click();
				await after(33);
			}
		},
		field: (name: "amount" | "slippage") =>
			m.q<HTMLInputElement>(`input[data-field=${name}]`).value,
		callsTo: (name: string) => app.calls.filter((c) => c.name === name).map((c) => c.args),
		/** Swaps that were sent, as opposed to simulated. */
		swaps: () =>
			app.calls
				.filter((c) => c.name === "swap_tokens" && !c.args.simulate)
				.map((c) => c.args),
	};
}
