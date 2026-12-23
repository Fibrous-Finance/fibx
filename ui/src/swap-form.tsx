import { useState } from "preact/hooks";
import type { App } from "@modelcontextprotocol/ext-apps";
import { primaryAction } from "./action.js";
import { amountProblem, exceeds, held, isBlank, minus } from "./amount.js";
import { ErrorDetails } from "./error-details.js";
import { currentImpact, isLocked, type State, type Tx } from "./machine.js";
import {
	amountsOf,
	formatAmountShort,
	formatPercent,
	formatUsd,
	hasRoute,
	impactOf,
	impactSeverity,
	routeLabel,
	slippageProblem,
} from "./quote.js";
import { Refused } from "./refused.js";
import { shortAddress } from "./status.js";
import type { Balances, NativeCoin } from "./types.js";
import type { SwapFlow } from "./use-swap.js";

/** Each settled or unsettled kind, in the word and the colour the status line gives it. */
const TX_STATUS: Partial<Record<State["kind"], { word: string; dot: "ok" | "warn" | "err" }>> = {
	broadcast: { word: "waiting for confirmation", dot: "warn" },
	confirmed: { word: "confirmed", dot: "ok" },
	reverted: { word: "reverted", dot: "err" },
	unknown: { word: "unresolved", dot: "warn" },
};

/** A USD value, or an explicit dash where the route carried no price. */
function UsdValue({ value }: { value: number | null }) {
	return (
		<span
			title={value === null ? "No price for this token, so its value is unknown." : undefined}
		>
			{value === null ? "—" : `~${formatUsd(value)}`}
		</span>
	);
}

export function SwapForm({
	app,
	flow,
	connected,
	asksInWallet,
	balances,
	native,
	onPickToken,
	onConnect,
}: {
	app: App;
	flow: SwapFlow;
	connected: boolean;
	asksInWallet: boolean;
	balances: Balances | null;
	native: NativeCoin;
	onPickToken: (side: "from" | "to") => void;
	onConnect: () => void;
}) {
	/** The explorer link this host would not open, so that a later one is still offered. */
	const [refusedLink, setRefusedLink] = useState<string | null>(null);

	const { state } = flow;
	const { terms } = state;
	const locked = isLocked(state);

	const available = connected ? held(balances, terms.from) : undefined;
	const receiving = connected ? held(balances, terms.to) : undefined;
	// The fee is paid in the native coin, so a swap of all of it fails when it is
	// sent, after a simulation that passed.
	const isNative = terms.from.toLowerCase() === native.symbol.toLowerCase();
	const spendable =
		available !== undefined && isNative ? minus(available, native.reserve) : available;

	const badAmount = isBlank(terms.amount) ? null : amountProblem(terms.amount);
	const badSlippage = slippageProblem(flow.slippage);
	const short = available !== undefined && exceeds(terms.amount, available);

	// The one source of the button's label and of whether it can be pressed.
	const primary = primaryAction({
		state,
		connected,
		asksInWallet,
		blank: isBlank(terms.amount),
		amountProblem: badAmount,
		slippageProblem: badSlippage,
		short,
		quoting: flow.quoting,
		stale: flow.stale,
		checking: flow.checking,
	});

	function onPrimary() {
		switch (primary.intent) {
			case "connect":
				return onConnect();
			case "check":
				return void flow.checkAgain();
			case "swap-again":
			case "refresh":
				return flow.refreshQuote();
			case "retry":
				return flow.retry();
			case "accept-impact":
				return flow.acceptImpact();
			case "simulate":
				return void flow.simulate();
			case "swap":
				return void flow.swap();
			default:
				// The rest only say why there is nothing to press.
				return;
		}
	}

	async function openExplorer(url: string) {
		try {
			const { isError } = await app.openLink({ url });
			if (isError) setRefusedLink(url);
		} catch {
			setRefusedLink(url);
		}
	}

	const tx = "tx" in state ? state.tx : null;
	const quote = state.offer?.quote ?? null;
	const routed = quote && hasRoute(quote) ? quote.quote : null;
	const impact = routed ? impactOf(quote!) : null;
	const amounts = tx?.amounts ?? (quote ? amountsOf(quote) : null);
	const status = TX_STATUS[state.kind];

	return (
		<div class="card">
			<div class="boxes">
				<div class="box">
					<div class="box-top">
						<input
							class="box-amount"
							data-field="amount"
							inputMode="decimal"
							autocomplete="off"
							placeholder="0"
							aria-label={`Amount of ${terms.from} to swap`}
							aria-invalid={badAmount !== null}
							aria-describedby={badAmount ? "amount-problem" : undefined}
							value={terms.amount}
							disabled={locked}
							onInput={(e) => flow.editAmount(e.currentTarget.value)}
						/>
						<TokenButton side="from" symbol={terms.from} {...{ locked, onPickToken }} />
					</div>
					<div class="box-meta">
						<span>{routed && <UsdValue value={routed.usdIn} />}</span>
						{available !== undefined && spendable !== undefined && (
							// The balance is the ceiling on this amount, so it is also
							// the control that fills it in.
							<button
								class={`bal ${short ? "over" : ""}`}
								data-action="max"
								aria-label={`${formatAmountShort(available)} ${terms.from} held. Swap ${
									isNative ? "all but what the network fee needs" : "all of it"
								}.`}
								title={
									isNative
										? `Use it all, less ${native.reserve} ${native.symbol} for the network fee`
										: "Use the whole balance"
								}
								disabled={locked || isBlank(spendable)}
								onClick={() => flow.editAmount(spendable)}
							>
								{`${formatAmountShort(available)} ${terms.from}`}
							</button>
						)}
					</div>
				</div>

				<div class="seam">
					<button
						class="flip-btn"
						data-action="flip"
						aria-label="Swap the two tokens"
						onClick={flow.flip}
						disabled={locked}
					>
						<span aria-hidden="true">⇅</span>
					</button>
				</div>

				<div class="box">
					<div class="box-top">
						<span class="box-amount">
							<span class="sr-only">You receive about </span>
							{amounts?.amountOut ? formatAmountShort(amounts.amountOut) : "—"}
						</span>
						<TokenButton side="to" symbol={terms.to} {...{ locked, onPickToken }} />
					</div>
					<div class="box-meta">
						<span>
							{routed && (
								<>
									<UsdValue value={routed.usdOut} />{" "}
									{impact === null ? (
										<span title="It takes a price for both tokens, and one is missing or cannot be right.">
											Price impact unknown
										</span>
									) : (
										<span class={`impact ${impactSeverity(impact)}`}>
											Price impact {formatPercent(impact)}
										</span>
									)}
								</>
							)}
						</span>
						{receiving !== undefined && (
							<span class="bal">
								<span class="sr-only">You hold </span>
								{`${formatAmountShort(receiving)} ${terms.to}`}
							</span>
						)}
					</div>
				</div>
			</div>
			{badAmount && (
				<p class="error" role="alert" id="amount-problem">
					{badAmount}
				</p>
			)}

			{quote && (
				<div class="chip">
					<span aria-hidden="true">⇄</span> {quote.rate}
				</div>
			)}

			<div class="detail-line">
				{routed && (
					<span
						class="detail-sep"
						title="The least this swap pays out. If the price falls below it, the swap fails instead."
					>
						Min {formatAmountShort(routed.minReceived)} {routed.toToken}
					</span>
				)}
				<span class="detail-sep">
					Slippage{" "}
					<input
						class="mono"
						data-field="slippage"
						inputMode="decimal"
						autocomplete="off"
						aria-label="Slippage, in percent"
						aria-invalid={badSlippage !== null}
						aria-describedby={badSlippage ? "slippage-problem" : undefined}
						value={flow.slippage}
						disabled={locked}
						onInput={(e) => flow.editSlippage(e.currentTarget.value)}
					/>
					%
				</span>
				{"sim" in state && state.sim.estimatedFee && (
					<span class="detail-sep">Fee ≈ {state.sim.estimatedFee}</span>
				)}
				{routed && routed.route.length > 0 && (
					<span class="detail-route">via {routed.route.map(routeLabel).join(" › ")}</span>
				)}
			</div>
			{badSlippage && (
				<p class="error" role="alert" id="slippage-problem">
					{badSlippage}
				</p>
			)}

			{state.kind === "failed" && (
				<ErrorDetails explained={state.explained}>
					{(state.explained.action === "pick-from" ||
						state.explained.action === "pick-to") && (
						<button
							class="ghost"
							data-action="pick-another"
							onClick={() =>
								onPickToken(state.explained.action === "pick-to" ? "to" : "from")
							}
						>
							Choose a different token
						</button>
					)}
					{state.approval && (
						<p class="muted">
							The approval before it had gone through (
							<span class="mono" title={state.approval}>
								{shortAddress(state.approval)}
							</span>
							), so the router may spend {terms.amount} {terms.from} from this wallet.
							Trying again uses it.
						</p>
					)}
				</ErrorDetails>
			)}

			{(state.kind === "quoted" || state.kind === "simulated") && (
				<ImpactWarning state={state} />
			)}

			{primary.intent === "swap" &&
				state.kind === "simulated" &&
				state.sim.requiresApproval && (
					<p class="muted">
						The router needs an approval for {terms.from} first, so this is two
						transactions
						{asksInWallet ? ", and your wallet asks about each." : "."}
						{state.sim.simulated &&
							" Only the approval could be tried out on this network. Your balance and your policy allow the swap, but it can still fail once the approval has gone through."}
					</p>
				)}

			<button
				class="primary"
				data-action="primary"
				data-intent={primary.intent}
				disabled={!primary.enabled && !primary.busy}
				aria-disabled={primary.busy}
				onClick={(e) => {
					// The second click of a double click on Simulate must not be the
					// one that sends the swap.
					if (primary.enabled && e.detail < 2) onPrimary();
				}}
			>
				{primary.label}
			</button>

			{tx && status && (
				<div class="status-row">
					<span class={`dot ${status.dot}`} aria-hidden="true">
						●
					</span>
					{/* Lower case here, capitalised by the stylesheet: the word is the
					    machine's, not the card's. */}
					<span class="status-label">{status.word}</span>
					{tx.hash && (
						<>
							<span class="muted" aria-hidden="true">
								·
							</span>
							<span class="mono" title={tx.hash}>
								{shortAddress(tx.hash)}
							</span>
						</>
					)}
					{tx.explorer &&
						(tx.explorer === refusedLink ? (
							<Refused>
								This host can't open links — the hash above is the transaction.
							</Refused>
						) : (
							<button
								class="link-btn"
								data-action="explorer"
								onClick={() => void openExplorer(tx.explorer!)}
							>
								View on explorer
							</button>
						))}
				</div>
			)}

			{(tx?.isEarlier || tx?.wallet === null) && (
				<p class="muted">
					{tx.isEarlier
						? "An earlier call had already asked for exactly this swap."
						: // Found in the server's record when the card was opened again.
							`FibX has a swap of ${tx.amounts.amountIn} ${tx.amounts.tokenIn} on record from ${new Date(tx.pressedAt).toLocaleString()}, after this card was first opened.`}{" "}
					Nothing was sent just now.
				</p>
			)}

			{state.kind === "unknown" && (
				<>
					<p class="muted" role="alert">
						{unresolved(state.tx, asksInWallet)} This card will not send it again: once
						you are sure that it is gone, open FibX anew.
					</p>
					{state.note && <p class="muted">{state.note}</p>}
					{state.reason && (
						<details>
							<summary>details</summary>
							<pre class="mono">{state.reason}</pre>
						</details>
					)}
				</>
			)}
		</div>
	);
}

/** What is known of a swap that has no outcome, and where to look for one. */
function unresolved({ hash }: Tx, asksInWallet: boolean): string {
	if (hash) {
		return "Nobody could tell what became of this swap. It may have gone through, and it still may. Check your wallet's activity.";
	}
	return asksInWallet
		? "No answer came back about this swap. It may have been sent, or still be waiting for approval in your wallet. Check your wallet's activity, and reject the request there if you no longer want it."
		: "No answer came back about this swap. It may have been sent. Check your wallet's activity.";
}

function TokenButton({
	side,
	symbol,
	locked,
	onPickToken,
}: {
	side: "from" | "to";
	symbol: string;
	locked: boolean;
	onPickToken: (side: "from" | "to") => void;
}) {
	return (
		<button
			class="token-btn"
			data-action={`pick-${side}`}
			aria-haspopup="dialog"
			aria-label={`${symbol}. Choose the token to ${side === "from" ? "pay with" : "receive"}`}
			disabled={locked}
			onClick={() => onPickToken(side)}
		>
			{symbol} <span aria-hidden="true">▾</span>
		</button>
	);
}

/** What a high price impact means, beside the button that asks to accept it. */
function ImpactWarning({ state }: { state: State }) {
	const impact = currentImpact(state);
	if (impact === null) return null;
	return (
		<p class="notice">
			{impact === "unknown"
				? "FibX has no usable price for one of these tokens, so it cannot tell how much this swap loses."
				: `At current prices you get back about ${formatPercent(impact)} less than you put in. A smaller amount usually loses less.`}
		</p>
	);
}
