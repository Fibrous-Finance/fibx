import { useRef, useState } from "preact/hooks";
import type { App } from "@modelcontextprotocol/ext-apps";
import { callJson } from "./rpc.js";
import { FibxLockup } from "./logo.js";
import { explainError } from "./errors.js";
import { describeSession, shortAddress } from "./status.js";
import { Pairing } from "./pairing.js";
import { PolicySection } from "./policy.js";
import { SwapForm } from "./swap-form.js";
import { TokenPicker } from "./picker.js";
import type { AuthStatus, Snapshot, Terms, TokenInfo } from "./types.js";

const CHAINS = ["base", "hyperevm", "monad"] as const;
const NATIVE: Record<string, string> = { base: "ETH", hyperevm: "HYPE", monad: "MON" };

type View = { kind: "form" } | { kind: "pairing" } | { kind: "picker"; side: "from" | "to" };

function defaultTerms(chain: string): Terms {
	return { from: NATIVE[chain] ?? "ETH", to: "USDC", amount: "", slippage: 0.5 };
}

export function FibxApp({ app, snapshot }: { app: App; snapshot: Snapshot }) {
	const [chain, setChain] = useState(snapshot.chain);
	const [auth, setAuth] = useState<AuthStatus>(snapshot.auth);
	const [balances, setBalances] = useState(snapshot.balances);
	const [terms, setTerms] = useState<Terms>(snapshot.terms ?? defaultTerms(snapshot.chain));
	const [quote, setQuote] = useState(snapshot.quote);
	const [quoteError, setQuoteError] = useState(snapshot.quoteError);
	const [view, setView] = useState<View>({ kind: "form" });
	// A count, not a flag: see PolicySection's `openNonce`. A second refusal
	// after the user collapsed the section has to re-open it.
	const [policyOpenNonce, setPolicyOpenNonce] = useState(0);
	// Ending the session is a two-step. `logout` deletes session.json, and on
	// the imported-key path that file *is* the encrypted key — so the address
	// asks first, and is inert until it has.
	const [confirmingEnd, setConfirmingEnd] = useState(false);
	const [endingSession, setEndingSession] = useState(false);
	const [swapLocked, setSwapLocked] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// Network changes and post-swap refreshes can overlap. Only the newest
	// request may update the mounted widget; otherwise a slower response from
	// the previous chain can overwrite the balance for the selected one.
	const refreshNonce = useRef(0);

	async function refresh(targetChain = chain) {
		const nonce = ++refreshNonce.current;
		try {
			const a = await callJson<AuthStatus>(app, "get_auth_status", { chain: targetChain });
			if (nonce !== refreshNonce.current) return;
			const nextBalances = a.authenticated
				? (
						await callJson<{ balances: Record<string, string> }>(app, "get_balance", {
							chain: targetChain,
						})
					).balances
				: null;
			if (nonce !== refreshNonce.current) return;
			setAuth(a);
			setBalances(nextBalances);
			setError(null);
			void app
				.updateModelContext({
					content: [
						{
							type: "text",
							text: a.authenticated
								? `Wallet connected: ${a.walletAddress} on ${targetChain}`
								: "No wallet connected.",
						},
					],
				})
				.catch(() => {});
		} catch (e) {
			if (nonce !== refreshNonce.current) return;
			setBalances(null);
			setError(explainError(e, {}).title);
		}
	}

	// Only the token pair is chain-specific. The amount and the slippage the
	// user typed are theirs, and discarding them made a chain switch cost the
	// whole form. The null quote is what the form re-quotes from.
	function changeChain(next: string) {
		const defaults = defaultTerms(next);
		setChain(next);
		setTerms((cur) => ({ ...defaults, amount: cur.amount, slippage: cur.slippage }));
		setQuote(null);
		setQuoteError(null);
		setBalances(null);
		setError(null);
		void refresh(next);
	}

	function picked(side: "from" | "to", t: TokenInfo) {
		setTerms((cur) => ({ ...cur, [side]: t.symbol }));
		setQuote(null);
		setQuoteError(null);
		setView({ kind: "form" });
	}

	async function endSession() {
		setEndingSession(true);
		try {
			await callJson(app, "logout", {});
			await refresh();
		} catch (e) {
			setError(explainError(e, {}).title);
		} finally {
			setEndingSession(false);
			setConfirmingEnd(false);
		}
	}

	// Unreachable while `authenticated` implies a `sessionType`; if it ever did
	// fire it would call an imported key a WalletConnect session and suppress
	// the "bounded by policy only" warning that path depends on.
	const sessionKind = auth.sessionType ?? "walletconnect";
	const session = describeSession(sessionKind);

	return (
		<div data-fibx-app class="app">
			<header class="row app-header">
				<FibxLockup />
				<select
					class="hpill"
					value={chain}
					aria-label="Chain"
					disabled={swapLocked}
					title={swapLocked ? "Wait for the current swap to finish." : undefined}
					onChange={(e) => changeChain(e.currentTarget.value)}
				>
					{CHAINS.map((c) => (
						<option value={c} key={c}>
							{c}
						</option>
					))}
				</select>
				{auth.authenticated && auth.walletAddress ? (
					<button
						class="hpill mono"
						data-action="wallet"
						title={auth.walletAddress}
						disabled={endingSession || swapLocked}
						onClick={() => setConfirmingEnd(true)}
					>
						{shortAddress(auth.walletAddress)}
					</button>
				) : (
					<button
						class="hpill"
						data-action="wallet"
						disabled={swapLocked}
						onClick={() => setView({ kind: "pairing" })}
					>
						Connect
					</button>
				)}
			</header>

			{confirmingEnd && (
				<div class="row">
					<span class="muted">End this session?</span>
					{/* `danger` on the one that destroys the session, and not on
					    Keep — the same shape as the policy wipe. */}
					<button
						class="ghost danger"
						data-action="end-session"
						disabled={endingSession || swapLocked}
						onClick={() => void endSession()}
					>
						End session
					</button>
					<button
						class="ghost"
						data-action="keep-session"
						disabled={endingSession || swapLocked}
						onClick={() => setConfirmingEnd(false)}
					>
						Keep
					</button>
				</div>
			)}

			{/* Which of the three signing paths this is, in one line. Only the
			    path where the local policy is the only bound gets a pill; the
			    other two are information, and a pill on information trains the
			    eye to ignore the one that matters. */}
			{auth.authenticated && (
				<div class="session-line">
					<span class="muted">
						{session.approvesPerTransaction
							? `${session.label} · approves on your phone`
							: session.label}
					</span>
					{session.policyIsOnlyBound && (
						<span class="pill warn">bounded by policy only</span>
					)}
				</div>
			)}

			{error && <p class="error">{error}</p>}

			{view.kind === "pairing" && (
				<Pairing
					app={app}
					onConnected={async () => {
						await refresh();
						setView({ kind: "form" });
					}}
					onCancel={() => setView({ kind: "form" })}
				/>
			)}

			{view.kind === "picker" && (
				<TokenPicker
					app={app}
					chain={chain}
					// Exclude the opposite side's token: handleGetQuote rejects
					// from === to with a message no explainError branch maps,
					// so picking from must not let the user land on terms.to
					// (and vice versa).
					exclude={view.side === "from" ? terms.to : terms.from}
					onPick={(t) => picked(view.side, t)}
					onClose={() => setView({ kind: "form" })}
				/>
			)}

			{view.kind === "form" && (
				<SwapForm
					app={app}
					chain={chain}
					terms={terms}
					quote={quote}
					quoteError={quoteError}
					balances={balances}
					connected={auth.authenticated}
					onPickToken={(side) => setView({ kind: "picker", side })}
					onConnect={() => setView({ kind: "pairing" })}
					onPolicyRefusal={() => setPolicyOpenNonce((n) => n + 1)}
					// A settled swap moved the balance the header line and the
					// shortfall guard are both drawn from.
					onSettled={refresh}
					onLockedChange={setSwapLocked}
				/>
			)}

			<PolicySection
				app={app}
				initial={snapshot.policy}
				sessionKind={sessionKind}
				openNonce={policyOpenNonce}
				writesDisabled={swapLocked}
			/>
		</div>
	);
}
