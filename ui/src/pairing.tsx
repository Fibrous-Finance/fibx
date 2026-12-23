import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { App } from "@modelcontextprotocol/ext-apps";
import { ErrorDetails } from "./error-details.js";
import { explainError, type Explained } from "./errors.js";
import { Refused } from "./refused.js";
import { callAsPerson, callJson, pictureIn, readResult, type ToolResult } from "./rpc.js";
import type { ConnectStatus } from "./status.js";
import type { AuthStatus, Pairing as PairingInfo } from "./types.js";

/** As long as a wallet can still answer a pairing. */
const PAIRING_WAIT_MS = 5 * 60_000;

/**
 * Looks in a row that fail before the wait is given up. One says nothing about the
 * pairing, which the phone can still approve.
 */
const MAX_MISSES = 5;

type Phase =
	| { kind: "idle" }
	| { kind: "opening" }
	| { kind: "waiting"; pairing: PairingInfo }
	| { kind: "expired"; pairing: PairingInfo }
	| { kind: "failed"; explained: Explained };

/**
 * Copy to the clipboard with a fallback chain, not a single call: the modern
 * `navigator.clipboard` API is what a host declares support for, but a
 * sandboxed host can still refuse it at call time. `execCommand("copy")` on a
 * hidden, selected textarea is the legacy path, and it usually survives a
 * sandbox that blocks the modern one — which is the whole reason it runs
 * second rather than being skipped. Only when both fail is there nothing left
 * to offer the caller but "unavailable".
 */
export async function copyText(text: string): Promise<"clipboard" | "execCommand" | "unavailable"> {
	try {
		if (navigator.clipboard?.writeText) {
			await navigator.clipboard.writeText(text);
			return "clipboard";
		}
	} catch {
		// fall through to the legacy path
	}
	try {
		const ta = document.createElement("textarea");
		ta.value = text;
		ta.setAttribute("readonly", "");
		ta.style.position = "fixed";
		ta.style.opacity = "0";
		document.body.appendChild(ta);
		ta.select();
		const ok = document.execCommand("copy");
		ta.remove();
		if (ok) return "execCommand";
	} catch {
		// fall through
	}
	return "unavailable";
}

export function Pairing({
	app,
	shown,
	refresh,
	onLeave,
	onOutdated,
	announce,
}: {
	app: App;
	/** The session this card shows, which a new one replaces. */
	shown: Pick<AuthStatus, "walletAddress" | "sessionType">;
	/** Reads the session again. The shell closes this view once there is a wallet. */
	refresh: () => Promise<unknown>;
	onLeave: () => void;
	/** The session is another one than `shown`, and the server would not replace it unseen. */
	onOutdated: (explained: Explained) => void;
	announce: (text: string) => void;
}) {
	const [phase, setPhase] = useState<Phase>({ kind: "idle" });
	const [copyState, setCopyState] = useState<"ready" | "copied" | "unavailable">("ready");
	const [walletLinkState, setWalletLinkState] = useState<"ready" | "refused">("ready");
	// The poll below can outlive this view: the shell closes it, or the host tears
	// the frame down. Checked after every await.
	const alive = useRef(true);
	useEffect(() => {
		alive.current = true;
		// A wallet approved after an earlier wait was given up is already here, and
		// a new pairing would end that session.
		void refresh();
		return () => {
			alive.current = false;
		};
	}, []);

	// Each stage replaces the controls of the one before, the focused one too.
	const card = useRef<HTMLDivElement>(null);
	const stage = phase.kind === "waiting" || phase.kind === "expired" ? "code" : "start";
	useLayoutEffect(() => {
		const control = stage === "start" ? "connect" : "open-wallet";
		card.current?.querySelector<HTMLElement>(`[data-action="${control}"]`)?.focus();
	}, [stage]);

	async function connect() {
		setPhase({ kind: "opening" });
		let pairing: PairingInfo;
		try {
			pairing = await callAsPerson(app, "connect_wallet", shown, readPairing);
		} catch (e) {
			if (!alive.current) return;
			const explained = explainError(e);
			if (explained.action === "refresh") onOutdated(explained);
			else setPhase({ kind: "failed", explained });
			return;
		}
		if (!alive.current) return;
		setPhase({ kind: "waiting", pairing });
		setCopyState("ready");
		setWalletLinkState("ready");
		announce("Scan the QR code with your wallet, or open or copy the link.");

		// The pairing exists as soon as that call returns. Approval happens on
		// someone's phone, so the answer comes by asking for it.
		const until = Date.now() + PAIRING_WAIT_MS;
		let misses = 0;
		while (Date.now() < until) {
			await new Promise((resolve) => setTimeout(resolve, 1000));
			if (!alive.current) return;
			let result: ConnectStatus;
			try {
				const { pairingId } = pairing;
				result = await callJson<ConnectStatus>(app, "get_connect_status", { pairingId });
			} catch (e) {
				if (!alive.current) return;
				misses += 1;
				if (misses < MAX_MISSES) continue;
				setPhase({ kind: "failed", explained: explainError(e) });
				return;
			}
			if (!alive.current) return;
			misses = 0;
			if (result.status === "pending") continue;
			if (result.status !== "connected") {
				setPhase({ kind: "failed", explained: notPaired(result) });
				return;
			}
			announce("Wallet connected.");
			await refresh();
			// Still open: the session could not be read. The form says so.
			if (alive.current) onLeave();
			return;
		}
		setPhase({ kind: "expired", pairing });
		announce("The pairing expired.");
	}

	async function openWallet(uri: string) {
		try {
			const { isError } = await app.openLink({ url: uri });
			if (isError && alive.current) setWalletLinkState("refused");
		} catch {
			if (alive.current) setWalletLinkState("refused");
		}
	}

	async function copy(uri: string) {
		const how = await copyText(uri);
		if (!alive.current) return;
		if (how === "unavailable") return setCopyState("unavailable");
		setCopyState("copied");
		announce("Copied.");
		setTimeout(() => alive.current && setCopyState("ready"), 1500);
	}

	const backButton = (
		<button
			class="ghost wide"
			data-action="back"
			onClick={() => {
				// An approval can still come in after the wait is given up.
				void refresh();
				onLeave();
			}}
		>
			Back
		</button>
	);

	if (phase.kind === "idle" || phase.kind === "opening" || phase.kind === "failed") {
		const opening = phase.kind === "opening";
		return (
			<div class="card" ref={card}>
				<p class="muted">Pair your own wallet to sign from it.</p>
				{phase.kind === "failed" && <ErrorDetails explained={phase.explained} />}
				<button
					class="primary"
					data-action="connect"
					aria-disabled={opening}
					onClick={() => {
						if (!opening) void connect();
					}}
				>
					{opening ? "Opening a pairing…" : "Connect a wallet"}
				</button>
				{backButton}
			</div>
		);
	}

	const { pairing } = phase;
	return (
		<div class="card" ref={card}>
			<div class="row">
				<span class={`pill ${phase.kind === "expired" ? "warn" : ""}`}>
					{phase.kind === "expired" ? "expired" : "waiting for the wallet"}
				</span>
			</div>
			{/* The same box the amounts sit in, so the pairing view reads as
			    part of the card rather than as a different screen. */}
			<div class="box">
				{pairing.qrDataUri && (
					<img class="qr" src={pairing.qrDataUri} alt="QR code that pairs your wallet" />
				)}
				<textarea
					class="uri"
					readOnly
					aria-label="Pairing link"
					value={pairing.uri}
					onFocus={(e) => e.currentTarget.select()}
				/>
			</div>
			<div class="row">
				{walletLinkState === "ready" ? (
					<button
						class="ghost wide"
						data-action="open-wallet"
						onClick={() => void openWallet(pairing.uri)}
					>
						Open in your wallet
					</button>
				) : (
					<Refused>
						This host can't open wallet links — scan the QR or copy the link.
					</Refused>
				)}
			</div>
			<div class="row">
				{copyState !== "unavailable" ? (
					<button
						class="ghost wide"
						data-action="copy"
						onClick={() => void copy(pairing.uri)}
					>
						{copyState === "copied" ? "Copied" : "Copy link"}
					</button>
				) : (
					<Refused>
						Clipboard unavailable here — select the link above and copy it.
					</Refused>
				)}
				{phase.kind === "expired" && (
					<button class="primary" data-action="pair-again" onClick={() => void connect()}>
						Try again
					</button>
				)}
				{backButton}
			</div>
		</div>
	);
}

/** The app's own tool has the QR code in its JSON, the model's has it beside that. */
function readPairing(result: ToolResult): PairingInfo {
	return { qrDataUri: pictureIn(result), ...readResult<PairingInfo>(result) };
}

/** Why a pairing ended without a wallet. The reason is the wallet's or the relay's own text. */
function notPaired({ status, error }: ConnectStatus): Explained {
	return {
		title: "The wallet did not connect",
		detail: error ?? (status === "unknown" ? "This pairing is no longer open." : undefined),
		severity: "warning",
	};
}
