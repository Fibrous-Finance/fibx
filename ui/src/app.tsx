import { useEffect, useRef, useState } from "preact/hooks";
import type { App } from "@modelcontextprotocol/ext-apps";
import { CHAINS } from "./chains.js";
import { ErrorDetails } from "./error-details.js";
import { explainError, type Explained } from "./errors.js";
import { useFocusNext } from "./focus.js";
import { FibxLockup } from "./logo.js";
import { isInFlight } from "./machine.js";
import { modelContext } from "./model-context.js";
import { Pairing } from "./pairing.js";
import { TokenPicker } from "./picker.js";
import { PolicySection } from "./policy.js";
import { isOld } from "./quote.js";
import { callAsPerson, callJson } from "./rpc.js";
import { describeSession, shortAddress } from "./status.js";
import { SwapForm } from "./swap-form.js";
import type { AuthStatus, Balances, Snapshot } from "./types.js";
import { useSwap } from "./use-swap.js";

type View = { kind: "form" } | { kind: "pairing" } | { kind: "picker"; side: "from" | "to" };

export function FibxApp({ app, snapshot }: { app: App; snapshot: Snapshot }) {
	// A re-opened conversation hands back the result it was first given. The
	// session, the balances and the policy may all have changed since.
	const [isReplay] = useState(() => isOld(Date.parse(snapshot.asOf)));
	// One from an earlier release can be on a chain FibX has left since.
	const [chain, setChain] = useState(snapshot.chain in CHAINS ? snapshot.chain : "base");
	const [auth, setAuth] = useState<AuthStatus>(snapshot.auth);
	const [balances, setBalances] = useState(isReplay ? null : snapshot.balances);
	const [view, setView] = useState<View>({ kind: "form" });
	// A count, not a flag: a second refusal has to open the section again.
	const [policyRefusals, setPolicyRefusals] = useState(0);
	const [ending, setEnding] = useState<"no" | "asking" | "underway">("no");
	const [error, setError] = useState<Explained | null>(null);
	/** What the live region says: the changes a screen reader would otherwise miss. */
	const [status, announce] = useState("");
	const [tell] = useState(() => modelContext(app));

	// For answers that arrive after a change of chain, and for a refresh asked for
	// by something that was drawn before one.
	const selectedChain = useRef(chain);
	const newestRefresh = useRef(0);

	async function refresh({ quietly = false } = {}): Promise<Balances | null> {
		const request = ++newestRefresh.current;
		const on = selectedChain.current;
		try {
			const next = await callJson<AuthStatus>(app, "get_auth_status", { chain: on });
			if (request !== newestRefresh.current) return null;
			// Before the balances: a wallet that has just connected is connected,
			// whether or not they can be read.
			setAuth(next);
			if (!quietly) {
				tell({
					wallet: next.authenticated
						? `Wallet connected: ${next.walletAddress} on ${on}.`
						: "No wallet connected.",
				});
			}
			const found = next.authenticated
				? await callJson<{ balances: Balances }>(app, "get_balance", { chain: on })
				: null;
			if (request !== newestRefresh.current) return null;
			setBalances(found?.balances ?? null);
			setError(null);
			return found?.balances ?? null;
		} catch (e) {
			if (request !== newestRefresh.current) return null;
			setBalances(null);
			setError(explainError(e));
			return null;
		}
	}

	useEffect(() => {
		if (isReplay) void refresh({ quietly: true });
		return () => {
			newestRefresh.current += 1;
		};
	}, []);

	const wallet = auth.authenticated ? auth.walletAddress : null;
	const session = wallet && auth.sessionType ? describeSession(auth.sessionType) : null;
	/**
	 * Goes with every change of session. Another card or a terminal can have put an
	 * imported key there since, and the server deletes only one that is shown here.
	 */
	const shown = { walletAddress: auth.walletAddress, sessionType: auth.sessionType };
	const flow = useSwap({
		app,
		snapshot,
		isReplay,
		selectedChain,
		wallet,
		asksInWallet: session?.approvesPerTransaction ?? false,
		balances,
		refresh,
		onPolicyRefusal: () => setPolicyRefusals((n) => n + 1),
		tell,
		announce,
	});
	const busy = isInFlight(flow.state);

	function changeChain(next: string) {
		selectedChain.current = next;
		setChain(next);
		setBalances(null);
		setError(null);
		flow.changeChain();
		void refresh();
	}

	// ------------------------------------------------------------------- focus

	const root = useRef<HTMLDivElement>(null);
	const focusOn = useFocusNext(root);
	/** The control that opened the view on screen, which is gone until that closes. */
	const opener = useRef("");

	function open(next: View, from: string) {
		opener.current = from;
		setView(next);
	}
	function backToForm() {
		focusOn(opener.current);
		setView({ kind: "form" });
	}
	function leavePairing() {
		backToForm();
		// The price has aged meanwhile, and a swap refused for want of a wallet can
		// be tried again.
		flow.refreshQuote();
	}
	useEffect(() => {
		if (wallet && view.kind === "pairing") leavePairing();
	}, [wallet]);
	useEffect(() => {
		// It was asked about the session before this one.
		if (ending !== "asking") return;
		focusOn("wallet");
		setEnding("no");
	}, [auth.walletAddress, auth.sessionType]);

	// ----------------------------------------------------------------- session

	async function endSession() {
		setEnding("underway");
		let failure: Explained | null = null;
		try {
			await callAsPerson(app, "logout", shown);
			announce("The session has ended.");
		} catch (e) {
			failure = explainError(e);
		}
		// Whatever the answer was, the header shows what is so now.
		await refresh();
		if (failure) setError(failure);
		// A simulation that passed is worth nothing for another session.
		if (failure?.action === "refresh") flow.refreshQuote();
		focusOn("wallet");
		setEnding("no");
	}

	return (
		<div
			data-fibx-app
			class="app"
			ref={root}
			onKeyDown={(e) => {
				// A held Enter presses again and again, and the primary button goes from
				// Simulate to Swap under it. Tab and the arrows may repeat.
				if (e.repeat && e.key === "Enter" && e.target instanceof HTMLButtonElement) {
					e.preventDefault();
				}
			}}
		>
			<header class="row app-header">
				<FibxLockup />
				<span class="select">
					<select
						class="hpill"
						value={chain}
						aria-label="Chain"
						disabled={busy}
						title={busy ? "Wait for the current swap to finish." : undefined}
						onChange={(e) => changeChain(e.currentTarget.value)}
					>
						{Object.entries(CHAINS).map(([name, { label }]) => (
							<option value={name} key={name}>
								{label}
							</option>
						))}
					</select>
				</span>
				<button
					class="hpill"
					data-action="wallet"
					title={wallet ?? undefined}
					aria-label={
						wallet ? `Wallet ${shortAddress(wallet)}. End the session` : undefined
					}
					disabled={busy}
					onClick={() => {
						if (!wallet) return open({ kind: "pairing" }, "wallet");
						focusOn("keep-session");
						setEnding("asking");
					}}
				>
					{wallet ? shortAddress(wallet) : "Connect"}
				</button>
			</header>

			{/* Two steps: ending a session deletes session.json, which on the
			    imported-key path is the key itself. */}
			{ending !== "no" && session && (
				<div class="card" role="group" aria-label="End this session?">
					<p id="ending">End this session? {session.ending}</p>
					<div class="row">
						<button
							class="ghost danger"
							data-action="end-session"
							aria-describedby="ending"
							aria-disabled={ending === "underway"}
							disabled={busy}
							onClick={() => {
								if (ending === "asking") void endSession();
							}}
						>
							{ending === "underway" ? "Ending…" : "End session"}
						</button>
						<button
							class="ghost"
							data-action="keep-session"
							aria-describedby="ending"
							disabled={ending === "underway"}
							onClick={() => {
								focusOn("wallet");
								setEnding("no");
							}}
						>
							Keep
						</button>
					</div>
				</div>
			)}

			{/* Which of the three signing paths this is. Only the one with no bound
			    but the local policy gets a pill: on the others it would be
			    information, and train the eye to skip the one that matters. */}
			{session && (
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
			{auth.sessionExpired && (
				<p class="notice">
					{auth.sessionType === "walletconnect" ? (
						"Your wallet is no longer connected. Connect it again here."
					) : (
						<>
							Your session has expired. Sign in again with{" "}
							<span class="mono">fibx auth login</span> in a terminal, or connect your
							own wallet here.
						</>
					)}
				</p>
			)}

			{error && <ErrorDetails explained={error} />}

			{view.kind === "pairing" && (
				<Pairing
					app={app}
					// Only the question above says that an imported key is deleted, so
					// nothing in here agrees to that.
					shown={
						auth.sessionType === "private-key"
							? { walletAddress: null, sessionType: null }
							: shown
					}
					refresh={refresh}
					onLeave={leavePairing}
					onOutdated={(explained) => {
						leavePairing();
						void refresh().then(() => setError(explained));
					}}
					announce={announce}
				/>
			)}

			{view.kind === "picker" && (
				<TokenPicker
					app={app}
					chain={chain}
					// A token cannot be swapped for itself, so the other side's is left out.
					exclude={flow.state.terms[view.side === "from" ? "to" : "from"]}
					announce={announce}
					onPick={({ symbol }) => {
						flow.pick(view.side, symbol);
						backToForm();
					}}
					onClose={backToForm}
				/>
			)}

			{view.kind === "form" && (
				<SwapForm
					app={app}
					flow={flow}
					connected={wallet !== null}
					asksInWallet={session?.approvesPerTransaction ?? false}
					balances={balances}
					native={CHAINS[chain].native}
					onPickToken={(side) => open({ kind: "picker", side }, `pick-${side}`)}
					onConnect={() => open({ kind: "pairing" }, "primary")}
				/>
			)}

			<PolicySection
				app={app}
				initial={snapshot.policy}
				isReplay={isReplay}
				isOnlyBound={session?.policyIsOnlyBound ?? false}
				chain={chain}
				refusals={policyRefusals}
				writesDisabled={busy}
				announce={announce}
			/>

			<p class="sr-only" role="status">
				{status}
			</p>
		</div>
	);
}
