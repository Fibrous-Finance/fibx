import { useEffect, useRef, useState } from "preact/hooks";
import type { App } from "@modelcontextprotocol/ext-apps";
import { amountProblem, held, isBlank, sameAmount } from "./amount.js";
import { defaultTerms } from "./chains.js";
import {
	approvalIn,
	explainError,
	hashIn,
	isUnconfirmed,
	provesNotSent,
	type Explained,
} from "./errors.js";
import {
	currentImpact,
	initialState,
	transition,
	type Amounts,
	type Event,
	type Offer,
	type State,
	type Tx,
} from "./machine.js";
import type { Facts } from "./model-context.js";
import {
	amountsOf,
	buildSwapArgs,
	formatAmountShort,
	formatPercent,
	hasRoute,
	highImpact,
	impactOf,
	isOld,
	operationOf,
	QUOTE_MAX_AGE_MS,
	quoteMatchesTerms,
	slippageProblem,
	type QuoteResult,
} from "./quote.js";
import { callJson, isOfEarlierCall, readResult, ToolError } from "./rpc.js";
import type {
	ActivityResult,
	Balances,
	BroadcastResult,
	Operation,
	Signed,
	SimulateResult,
	Snapshot,
	Terms,
	TxStatusResult,
} from "./types.js";

const DEBOUNCE_MS = 400;

/** Five minutes of refreshing a price nobody has touched. A card left open in a chat is not a ticker. */
const MAX_IDLE_REFRESHES = 10;

/** A swap waits for someone to find their phone, and the SDK's default is a minute. */
const SWAP_TIMEOUT_MS = 10 * 60_000;

/**
 * Far past a block on any chain here. By the clock and not by the number of looks:
 * when no endpoint answers, one look takes most of a minute.
 */
const RECEIPT_WAIT_MS = 2 * 60_000;

/** After that, a request in a wallet is void. */
const WALLET_ANSWERS_WITHIN_MS = 15 * 60_000;

type Receipt = Extract<TxStatusResult, { blockNumber: string }>;

/** Only a receipt settles a swap. "pending" and "not_found" can both still become one. */
function isReceipt(found: TxStatusResult): found is Receipt {
	return found.status === "confirmed" || found.status === "reverted";
}

const OTHER_TERMS = new ToolError(
	"It is for other terms than the ones on this card.",
	"ROUTE_REJECTED"
);

const UNCHECKED: Explained = {
	title: "FibX could not check for an earlier swap",
	detail: "The same swap may have been sent since this card was first opened. Look at your wallet's activity before you go on.",
	severity: "warning",
	action: "requote",
};

const placeOf = (wallet: string | null, chain: string) => `${wallet?.toLowerCase()}@${chain}`;

/** Whether an entry of the server's record is this trade. What it bought is not on record. */
const isTrade =
	(chain: string, operation: Operation, { amountIn, tokenIn }: Amounts) =>
	(entry: Signed) =>
		entry.chain === chain &&
		entry.action === operation &&
		entry.token?.toLowerCase() === tokenIn.toLowerCase() &&
		sameAmount(entry.amount ?? "", amountIn);

function openingState(snapshot: Snapshot, chain: string, isReplay: boolean): State {
	const { quote, quoteError } = snapshot;
	const terms = snapshot.terms ?? defaultTerms(chain);
	const start = initialState(terms);
	if (isReplay) return start;
	if (quoteError) {
		const { message, code, details } = quoteError;
		const explained = explainError(new ToolError(message, code, message, details), { terms });
		return transition(start, { type: "QUOTE_FAILED", explained });
	}
	if (!quote) return start;
	if (!quoteMatchesTerms(quote, terms, chain)) {
		return transition(start, { type: "QUOTE_FAILED", explained: explainError(OTHER_TERMS) });
	}
	// The server's clock can be ahead of this one, and a price is not good for longer.
	const at = Math.min(Date.now(), Date.parse(snapshot.asOf));
	return transition(start, { type: "QUOTE_ARRIVED", quote, at });
}

/** What the form draws, and what its controls do. */
export interface SwapFlow {
	state: State;
	/** The text in the slippage field. Only valid text reaches the terms. */
	slippage: string;
	/** A quote is due or in flight. */
	quoting: boolean;
	/** The quote is old, and nothing refreshes it any more. */
	stale: boolean;
	/** A look at an unresolved swap is out. */
	checking: boolean;
	editAmount: (text: string) => void;
	editSlippage: (text: string) => void;
	flip: () => void;
	pick: (side: "from" | "to", symbol: string) => void;
	/** To the selected chain. The pair belongs to one; the amount and the slippage are kept. */
	changeChain: () => void;
	refreshQuote: () => void;
	retry: () => void;
	acceptImpact: () => void;
	simulate: () => Promise<void>;
	swap: () => Promise<void>;
	/** One look at an unresolved swap. Reads only. */
	checkAgain: () => Promise<void>;
}

/**
 * The swap: its terms, its price and what became of it. It lives in the shell
 * rather than in the form, so that opening the token list or pairing a wallet
 * changes what is drawn and nothing about what is being traded.
 */
export function useSwap({
	app,
	snapshot,
	isReplay,
	selectedChain,
	wallet,
	asksInWallet,
	balances,
	refresh,
	onPolicyRefusal,
	tell,
	announce,
}: {
	app: App;
	snapshot: Snapshot;
	/** The snapshot is from an earlier visit, and so are its prices. */
	isReplay: boolean;
	/**
	 * A ref, because what is drawn on one chain can call back on another: a pairing
	 * takes minutes, and the price it then asks for has to be for the chain on screen.
	 */
	selectedChain: { readonly current: string };
	wallet: string | null;
	/** Whoever holds the wallet approves each transaction in it. */
	asksInWallet: boolean;
	balances: Balances | null;
	/** Reads the session and its balances again. */
	refresh: () => Promise<Balances | null>;
	onPolicyRefusal: () => void;
	tell: (facts: Facts) => void;
	announce: (text: string) => void;
}): SwapFlow {
	const [state, draw] = useState<State>(() =>
		openingState(snapshot, selectedChain.current, isReplay)
	);
	const [slippage, setSlippage] = useState(() => String(state.terms.slippage));
	const [quoting, setQuoting] = useState(false);
	const [stale, setStale] = useState(false);
	const [checking, setChecking] = useState(false);

	// Where the machine really is. A second press in the same tick, and an answer
	// that arrives between renders, both have to be judged by this and not by the
	// state they were drawn with.
	const machine = useRef(state);
	/** Swaps nobody could account for. Each locks the form for its own wallet and chain. */
	const unresolved = useRef(new Map<string, State>());
	/**
	 * For a card that is opened again: what was signed since it was first drawn,
	 * each trade until it has been shown. Null when that could not be read.
	 */
	const missed = useRef<Promise<Signed[] | null>>(Promise.resolve([]));

	const alive = useRef(true);
	const debounce = useRef<ReturnType<typeof setTimeout>>(undefined);
	const newestQuote = useRef(0);
	const idleRefreshes = useRef(0);
	/** The hashes of the swaps this card has shown the end of. */
	const settled = useRef<string[]>([]);

	/** False when the event did not apply. Then nothing it stood for may happen either. */
	function dispatch(ev: Event): boolean {
		const before = machine.current;
		const after = transition(before, ev);
		if (after === before) return false;
		if (before.kind === "unknown" && ev.type !== "MOVED") {
			unresolved.current.delete(placeOf(before.tx.wallet, before.tx.chain));
		}
		if (after.kind === "unknown") {
			unresolved.current.set(placeOf(after.tx.wallet, after.tx.chain), after);
		}
		machine.current = after;
		draw(after);
		return true;
	}

	useEffect(() => {
		alive.current = true;
		if (isReplay) {
			// Negated, so that a snapshot without a date leaves nothing out.
			const isSince = ({ at }: Signed) => !(Date.parse(at) < Date.parse(snapshot.asOf));
			missed.current = callJson<ActivityResult>(app, "get_activity", { limit: 100 }).then(
				({ transactions }) => transactions.filter(isSince),
				() => null
			);
		}
		if (machine.current.kind === "editing") {
			askForQuote(machine.current.terms, { idle: true });
		}
		return () => {
			alive.current = false;
			clearTimeout(debounce.current);
		};
	}, []);

	// ---------------------------------------------------------------- the price

	/** Stops waiting for a price: whatever was asked for is no longer wanted. */
	function dropQuote() {
		clearTimeout(debounce.current);
		newestQuote.current += 1;
		setQuoting(false);
		setStale(false);
	}

	function askForQuote(terms: Terms, { after = 0, idle = false } = {}) {
		dropQuote();
		if (isBlank(terms.amount) || amountProblem(terms.amount) !== null) return;
		const request = newestQuote.current;
		const on = selectedChain.current;
		setQuoting(true);
		idleRefreshes.current = idle ? idleRefreshes.current + 1 : 0;
		debounce.current = setTimeout(() => void fetchQuote(terms, on, request, idle), after);
	}

	async function fetchQuote(terms: Terms, on: string, request: number, idle: boolean) {
		// The newest request wins: one for an older amount or chain can answer last.
		const isWanted = () => alive.current && request === newestQuote.current;

		const record = await missed.current;
		if (!isWanted()) return;
		const isThis = isTrade(on, "swap", { amountIn: terms.amount, tokenIn: terms.from });
		const past = record?.find(isThis);
		if (!record || past) {
			// Said once. Going on from there is a decision.
			missed.current = Promise.resolve(record?.filter((entry) => !isThis(entry)) ?? []);
			setQuoting(false);
			if (past) return pickUp(past, terms);
			dispatch({ type: "QUOTE_FAILED", explained: UNCHECKED });
			return;
		}

		let quote: QuoteResult;
		try {
			quote = await callJson<QuoteResult>(app, "get_quote", {
				amount: terms.amount,
				from_token: terms.from,
				to_token: terms.to,
				chain: on,
				slippage: terms.slippage,
			});
			if (!quoteMatchesTerms(quote, terms, on)) throw OTHER_TERMS;
		} catch (e) {
			if (!isWanted()) return;
			setQuoting(false);
			const explained = explainError(e, { terms, balance: held(balances, terms.from) });
			dispatch({ type: "QUOTE_FAILED", explained });
			if (idle) return;
			tell({
				quote: `The FibX app has no quote for ${terms.amount} ${terms.from} to ${terms.to} on ${on}: ${explained.title}.`,
			});
			return;
		}
		if (!isWanted()) return;
		setQuoting(false);
		const hadSimulated = machine.current.kind === "simulated";
		dispatch({ type: "QUOTE_ARRIVED", quote, at: Date.now() });
		if (idle) {
			if (hadSimulated) announce("The price was refreshed. Simulate the swap again.");
			return;
		}
		const { amountIn, amountOut, tokenIn, tokenOut } = amountsOf(quote);
		const trade = `${amountIn} ${tokenIn} for about ${formatAmountShort(amountOut)} ${tokenOut}`;
		const impact = highImpact(impactOf(quote));
		const warning =
			impact === null
				? ""
				: ` Price impact ${impact === "unknown" ? "unknown" : formatPercent(impact)}.`;
		announce(`${trade}.${warning}`);
		tell({ quote: `On the FibX card now: ${trade} on ${on}. A quote, not a swap.` });
	}

	/** A new price for the same terms. The one on screen stays until it comes. */
	function refreshQuote(idle = false) {
		const { kind, terms } = machine.current;
		const keeps = kind === "quoted" || kind === "simulated";
		if (keeps || dispatch({ type: "TERMS_CHANGED", terms })) askForQuote(terms, { idle });
	}

	const hasBadSlippage = slippageProblem(slippage) !== null;
	useEffect(() => {
		if (state.kind !== "quoted" && state.kind !== "simulated") return;
		if (quoting || stale || hasBadSlippage) return;
		const due = state.offer.quotedAt + QUOTE_MAX_AGE_MS - Date.now();
		const timer = setTimeout(
			() => {
				if (idleRefreshes.current < MAX_IDLE_REFRESHES) refreshQuote(true);
				else setStale(true);
			},
			Math.max(0, due)
		);
		return () => clearTimeout(timer);
	}, [state, quoting, stale, hasBadSlippage]);

	// ---------------------------------------------------------------- the terms

	function edit(change: Partial<Terms>) {
		const terms = { ...machine.current.terms, ...change };
		if (dispatch({ type: "TERMS_CHANGED", terms })) {
			askForQuote(terms, { after: DEBOUNCE_MS });
		}
	}

	function editSlippage(text: string) {
		setSlippage(text);
		const next = Number(text);
		if (slippageProblem(text) === null && next !== machine.current.terms.slippage) {
			edit({ slippage: next });
		}
	}

	function flip() {
		const { terms, offer } = machine.current;
		const amount = offer ? amountsOf(offer.quote).amountOut : terms.amount;
		edit({ from: terms.to, to: terms.from, amount });
	}

	/** The unresolved swap that holds the form for this wallet on this chain. */
	function leftHere(): State | undefined {
		const of = (owner: string | null) =>
			unresolved.current.get(placeOf(owner, selectedChain.current));
		return of(wallet) ?? of(null);
	}

	/** Starts the form over, unless a swap was left unresolved here. */
	function startOver(terms: Terms) {
		const left = leftHere();
		if (!dispatch({ type: "MOVED", to: left ?? initialState(terms) })) return;
		if (!left) return askForQuote(terms);
		dropQuote();
		// Swapping again goes by its terms, so the field has to show them.
		setSlippage(String(left.terms.slippage));
	}

	function changeChain() {
		const { amount, slippage: percent } = machine.current.terms;
		startOver({ ...defaultTerms(selectedChain.current), amount, slippage: percent });
	}

	useEffect(() => {
		if (!wallet) return;
		const { kind, terms } = machine.current;
		if (kind === "unknown" || leftHere()) startOver(terms);
	}, [wallet]);

	// ------------------------------------------------------------- the swap itself

	/** Says what went wrong, and sets off what that calls for elsewhere on the card. */
	function refusal(e: unknown, terms: Terms, from: string): Explained {
		const balance = held(balances, terms.from);
		const explained = explainError(e, { terms, balance, wallet: from });
		if (explained.action === "policy") onPolicyRefusal();
		// The header is still showing a wallet the server no longer has.
		if (explained.action === "connect" || explained.action === "refresh") void refresh();
		return explained;
	}

	function acceptImpact() {
		const next = machine.current.kind === "quoted" ? "simulates" : "sends";
		if (dispatch({ type: "IMPACT_ACCEPTED" })) {
			announce(`Accepted. The same button now ${next} the swap.`);
		}
	}

	async function callSwap<T>(args: Record<string, unknown>) {
		const call = () =>
			app.callServerTool(
				{ name: "swap_tokens", arguments: args },
				{ timeout: SWAP_TIMEOUT_MS }
			);
		let result = await call();
		// The server cannot tell whether a slow answer arrived, so it holds it against
		// the next swap like it. If this card has shown how that one ended, the user
		// wants another.
		const told = JSON.stringify(result.content);
		if (isOfEarlierCall(result) && settled.current.some((hash) => told.includes(hash))) {
			result = await call();
		}
		return { answer: readResult<T>(result), isEarlier: isOfEarlierCall(result) };
	}

	/** This attempt, on the quote on screen. */
	function attempt(owner: string, { quote }: Offer): Tx {
		return {
			pressedAt: Date.now(),
			wallet: owner,
			chain: quote.chain,
			operation: operationOf(quote),
			amounts: amountsOf(quote),
			heldBefore: held(balances, machine.current.terms.from),
		};
	}

	async function simulate() {
		const { offer, terms } = machine.current;
		if (!offer || !wallet) return;
		if (isOld(offer.quotedAt)) return refreshQuote();
		const acceptedImpact = currentImpact(machine.current);
		if (!dispatch({ type: "SIMULATE" })) return;
		const tx = attempt(wallet, offer);
		announce("Simulating the swap.");
		try {
			const args = buildSwapArgs(offer.quote, { wallet, simulate: true, acceptedImpact });
			const { answer } = await callSwap<SimulateResult | BroadcastResult>(args);
			if (!alive.current) return;
			if ("txHash" in answer) return await follow({ ...tx, isEarlier: true }, answer);
			dispatch({ type: "SIMULATED", sim: answer, wallet });
			announce(
				answer.simulated
					? "Only the approval could be simulated. The same button now sends it, and then the swap."
					: "The simulation passed. The same button now sends the swap."
			);
		} catch (e) {
			if (!alive.current) return;
			// Simulating sends nothing, so this is about an earlier call for the same swap.
			if (isUnconfirmed(e)) return await loseTrack({ ...tx, isEarlier: true }, offer, e);
			dispatch({
				type: "CALL_FAILED",
				explained: refusal(e, terms, wallet),
				approval: approvalIn(e),
			});
		}
	}

	/** A failed simulation or swap can be tried on the quote it had, unless the price was the trouble. */
	function retry() {
		const { current } = machine;
		const onSameQuote =
			current.kind === "failed" && current.offer && current.explained.action !== "requote";
		if (onSameQuote) void simulate();
		else refreshQuote();
	}

	async function swap() {
		const simulated = machine.current;
		if (simulated.kind !== "simulated" || !wallet) return;
		const { offer, terms } = simulated;
		// It passed at a price, and for a wallet, that both have to be so still.
		if (isOld(offer.quotedAt) || simulated.wallet !== wallet) return refreshQuote();
		const acceptedImpact = currentImpact(simulated);
		if (!dispatch({ type: "SWAP" })) return;

		const tx = attempt(wallet, offer);
		announce(asksInWallet ? "Approve the swap in your wallet." : "Sending the swap.");
		tell({
			quote: null,
			swap: `The user pressed Swap in the FibX app: ${describeTrade(tx)}. There is no answer yet. Do not call swap_tokens for it.`,
		});

		let sent: Awaited<ReturnType<typeof callSwap<BroadcastResult>>>;
		try {
			const args = buildSwapArgs(offer.quote, { wallet, simulate: false, acceptedImpact });
			sent = await callSwap<BroadcastResult>(args);
			if (!sent.answer.txHash) throw new Error("No transaction hash came back.");
		} catch (e) {
			if (!alive.current) return;
			if (!provesNotSent(e)) return loseTrack(tx, offer, e);
			const explained = refusal(e, terms, wallet);
			const approval = approvalIn(e);
			dispatch({ type: "CALL_FAILED", explained, approval });
			tell({ swap: describeNotSent(tx, explained, approval) });
			return;
		}
		if (alive.current) await follow({ ...tx, isEarlier: sent.isEarlier }, sent.answer);
	}

	/** No answer, or one that settles nothing. The server may still know more. */
	async function loseTrack(tx: Tx, { quote }: Offer, e: unknown) {
		const hash = hashIn(e);
		// A wrap has no approval before it, so its hash can only be its own.
		const swapGoesTo = hash && hasRoute(quote) ? quote.quote.routerAddress : undefined;
		const lost: Tx = { ...tx, hash, swapGoesTo };
		const reason = e instanceof Error ? e.message : String(e);
		dispatch({ type: "SWAP_UNKNOWN", tx: lost, reason });
		tell({ swap: describeUnresolved(lost) });
		await checkAgain();
	}

	/** From the broadcast to the receipt. */
	async function follow(from: Tx, sent: BroadcastResult) {
		const { txHash: hash, explorer, amountIn, amountOut, tokenIn, tokenOut } = sent;
		const amounts = { amountIn, amountOut, tokenIn, tokenOut };
		const tx: Tx = { ...from, hash, explorer, amounts };
		dispatch({ type: "BROADCAST", tx });
		const what = tx.isEarlier
			? "An earlier call had already sent this swap. Nothing was sent now."
			: "The swap was sent.";
		announce(`${what} Waiting for it to confirm.`);
		tell({
			swap: `${what} It is waiting to confirm: tx ${hash}, ${describeTrade(tx)}. It has not settled, so do not report it as done.`,
		});

		await awaitReceipt(tx, Date.now() + RECEIPT_WAIT_MS);
	}

	/** Looks for the receipt until then, and once in any case. */
	async function awaitReceipt(tx: Tx, until: number) {
		let note: string | null;
		do {
			await new Promise((resolve) => setTimeout(resolve, 1000));
			if (!alive.current) return;
			note = await lookUp(tx);
			if (note === null) return;
		} while (Date.now() < until);
		dispatch({ type: "POLL_EXPIRED", note });
		tell({ swap: describeUnresolved(tx) });
	}

	/** Shows a swap that was sent, or asked for, while this card was closed. */
	async function pickUp({ at, chain: on, txHash: hash, explorer }: Signed, terms: Terms) {
		const tx: Tx = {
			pressedAt: Date.parse(at),
			recordedAt: at,
			wallet: null,
			chain: on,
			operation: "swap",
			amounts: { amountIn: terms.amount, tokenIn: terms.from },
			hash,
			explorer,
		};
		const kind = hash ? "broadcast" : "unknown";
		dispatch({ type: "MOVED", to: { kind, terms, offer: null, tx } });
		announce(`FibX already has a swap of ${terms.amount} ${terms.from} on record.`);
		// One that was signed long ago has had its time.
		if (hash) return awaitReceipt(tx, tx.pressedAt + RECEIPT_WAIT_MS);
		tell({ swap: describeUnresolved(tx) });
		return checkAgain();
	}

	function settle(tx: Tx, { status, blockNumber, explorer = tx.explorer }: Receipt) {
		if (tx.hash) settled.current.push(tx.hash);
		dispatch({ type: "RECEIPT", tx: { ...tx, explorer }, status });
		if (status === "confirmed") {
			announce("The swap is confirmed.");
			// What arrived is in the balance. The amount here is what was expected.
			tell({
				swap: `Swap settled in block ${blockNumber}: tx ${tx.hash}, ${describeTrade(tx)}. Read the balance for the exact amount received.`,
			});
		} else {
			announce("The swap reverted. Nothing was swapped.");
			tell({
				swap: `Swap tx ${tx.hash} on ${tx.chain} REVERTED: no tokens changed hands, only gas was spent. The ${tx.amounts.amountIn} ${tx.amounts.tokenIn} is still held.`,
			});
		}
		void refresh();
	}

	async function checkAgain() {
		const at = machine.current;
		if (at.kind !== "unknown") return;
		setChecking(true);
		const tx = at.tx.hash ? at.tx : await findInRecord(at.tx);
		const note = await (tx.hash ? lookUp(tx) : compareBalance(tx));
		if (!alive.current) return;
		setChecking(false);
		if (note && dispatch({ type: "CHECKED", tx, note })) announce(note);
	}

	/**
	 * The server writes down what it signs, so a swap whose answer was lost can
	 * still be found, by its terms and by when. Of two that match, nobody could
	 * say which is this one, and then neither is.
	 */
	async function findInRecord(tx: Tx): Promise<Tx> {
		const { chain: on, operation, amounts, pressedAt, recordedAt } = tx;
		const { transactions } = await callJson<ActivityResult>(app, "get_activity", {
			chain: on,
		}).catch(() => ({ transactions: [] }));
		const same = transactions.filter(isTrade(on, operation, amounts));
		const since = (time: number) => same.filter(({ at }) => Date.parse(at) >= time);

		let found = recordedAt ? same.filter(({ at }) => at === recordedAt) : since(pressedAt);
		if (found.length === 0) {
			// Turned away because another call is still asking a wallet for the same.
			// One that has its hash was not in the way.
			found = since(pressedAt - WALLET_ANSWERS_WITHIN_MS).filter((entry) => !entry.txHash);
		}
		const [match, ...others] = found;
		if (!match || others.length > 0) return tx;
		return { ...tx, recordedAt: match.at, hash: match.txHash, explorer: match.explorer };
	}

	/** What the chain says about it, or null when there is nothing left to say. */
	async function lookUp(tx: Tx): Promise<string | null> {
		const { hash, chain: on } = tx;
		let found: TxStatusResult;
		try {
			found = await callJson<TxStatusResult>(app, "get_tx_status", { hash, chain: on });
		} catch (e) {
			// It says nothing about the swap. The next look may get through.
			return `It could not be checked just now: ${explainError(e).title}.`;
		}
		if (!alive.current) return null;
		if (found.status === "not_found") {
			return "Checked just now: the network has no transaction with this hash. One that is sped up or cancelled in a wallet gets a new hash, so look for it there.";
		}
		const isApproval =
			tx.swapGoesTo !== undefined && found.to?.toLowerCase() !== tx.swapGoesTo.toLowerCase();
		if (!isReceipt(found)) {
			return `Checked just now: ${isApproval ? "only the approval before the swap was sent, and it" : "it"} is still pending.`;
		}
		if (!isApproval) {
			settle(tx, found);
			return null;
		}
		const wentThrough = found.status === "confirmed";
		const explained: Explained = {
			title: wentThrough
				? "The swap was not sent"
				: "The approval failed, so the swap was not sent",
			severity: "warning",
		};
		const approval = wentThrough ? hash : undefined;
		dispatch({ type: "NEVER_SENT", tx, explained, approval });
		tell({ swap: describeNotSent(tx, explained, approval) });
		return null;
	}

	/** Without a hash there is nothing to look up. What the wallet holds is what is left. */
	async function compareBalance({ amounts: { tokenIn }, heldBefore }: Tx): Promise<string> {
		const now = held(await refresh(), tokenIn);
		if (now === undefined) return "Your balances could not be read just now.";
		const before =
			heldBefore === undefined
				? ""
				: heldBefore === now
					? ", as before the swap"
					: `, and held ${formatAmountShort(heldBefore)} before the swap`;
		return `Checked just now: you hold ${formatAmountShort(now)} ${tokenIn}${before}.`;
	}

	return {
		state,
		slippage,
		quoting,
		stale,
		checking,
		editAmount: (text) => edit({ amount: text.trim() }),
		editSlippage,
		flip,
		pick: (side, symbol) => edit({ [side]: symbol }),
		changeChain,
		refreshQuote: () => refreshQuote(),
		retry,
		acceptImpact,
		simulate,
		swap,
		checkAgain,
	};
}

function describeTrade({ amounts, chain }: Tx): string {
	const { amountIn, tokenIn, amountOut, tokenOut } = amounts;
	const gives = amountOut === undefined ? "" : ` for about ${amountOut} ${tokenOut}`;
	return `${amountIn} ${tokenIn}${gives} on ${chain}`;
}

function describeNotSent(tx: Tx, { title }: Explained, approval: string | undefined): string {
	const left = approval
		? ` The approval before it had gone through: tx ${approval}. The router may spend that much ${tx.amounts.tokenIn} until it is used or revoked.`
		: "";
	return `The swap of ${describeTrade(tx)} was not sent: ${title}.${left}`;
}

function describeUnresolved(tx: Tx): string {
	const next = tx.hash
		? `Look up ${tx.hash} with get_tx_status, and ask the user to check their wallet.`
		: "Look for it with get_activity, and ask the user to check their wallet.";
	return `The outcome of a swap in the FibX app is unknown: ${describeTrade(tx)}. It may have gone through, and it still may. Do not say that it succeeded or failed, and do not call swap_tokens for it again. ${next}`;
}
