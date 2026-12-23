import { useEffect, useState } from "preact/hooks";
import type { App, McpUiToolResultNotification } from "@modelcontextprotocol/ext-apps";
import { FibxApp } from "./app.js";
import { ErrorDetails } from "./error-details.js";
import { explainError, type Explained } from "./errors.js";
import { FibxLockup } from "./logo.js";
import { readResult } from "./rpc.js";
import type { Snapshot } from "./types.js";

type Phase =
	| { kind: "opening" }
	/** The host never answered the handshake, which asking again can fix. */
	| { kind: "unreachable"; explained: Explained }
	/** There is nothing to draw: open_fibx failed, or was called off. */
	| { kind: "failed"; explained: Explained }
	| { kind: "open"; snapshot: Snapshot }
	/** The host is taking the frame away. Drawing nothing ends every timer in it. */
	| { kind: "closed" };

/** Everything before the first snapshot, and the end. `connect` performs the host handshake. */
export function Root({ app, connect }: { app: App; connect: () => Promise<void> }) {
	const [phase, setPhase] = useState<Phase>({ kind: "opening" });

	async function open() {
		setPhase({ kind: "opening" });
		try {
			await connect();
		} catch (e) {
			const { raw, title } = explainError(e);
			setPhase({
				kind: "unreachable",
				explained: {
					title: "FibX could not reach this chat app",
					raw: raw ?? title,
					severity: "error",
				},
			});
		}
	}

	useEffect(() => {
		// The first answer stands. A host that repeats it must not restart a card
		// with a swap under way.
		const settle = (next: Phase) =>
			setPhase((now) => (now.kind === "opening" || now.kind === "failed" ? next : now));

		const onResult = (result: McpUiToolResultNotification["params"]) => {
			try {
				settle({ kind: "open", snapshot: readResult<Snapshot>(result) });
			} catch (e) {
				settle({ kind: "failed", explained: explainError(e) });
			}
		};
		const onCancelled = () => {
			settle({
				kind: "failed",
				explained: {
					title: "Opening FibX was cancelled",
					detail: "Ask for it again to open it.",
					severity: "warning",
				},
			});
		};
		// Before the handshake: the host may send either right after it.
		app.addEventListener("toolresult", onResult);
		app.addEventListener("toolcancelled", onCancelled);
		app.onteardown = () => {
			setPhase({ kind: "closed" });
			return {};
		};
		void open();
		return () => {
			app.removeEventListener("toolresult", onResult);
			app.removeEventListener("toolcancelled", onCancelled);
			void app.close().catch(() => {});
		};
	}, []);

	if (phase.kind === "open") return <FibxApp app={app} snapshot={phase.snapshot} />;
	if (phase.kind === "closed") return null;
	return (
		<div data-fibx-app class="app">
			<FibxLockup />
			{phase.kind === "opening" ? (
				<p class="muted" role="status">
					opening…
				</p>
			) : (
				<ErrorDetails explained={phase.explained}>
					{phase.kind === "unreachable" && (
						<button data-action="reconnect" onClick={() => void open()}>
							Try again
						</button>
					)}
				</ErrorDetails>
			)}
		</div>
	);
}
