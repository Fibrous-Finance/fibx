import type { ComponentChildren } from "preact";
import type { Explained } from "./errors.js";

/** How every part of the card shows an error: what happened, what about it, and the raw text on request. */
export function ErrorDetails({
	explained,
	children,
}: {
	explained: Explained;
	/** What can be done about it. */
	children?: ComponentChildren;
}) {
	return (
		<div class="error-chip" role="alert">
			<span class={`pill ${explained.severity === "warning" ? "warn" : "err"}`}>
				{explained.title}
			</span>
			{explained.detail && <p class="muted">{explained.detail}</p>}
			{explained.raw && (
				<details>
					<summary>details</summary>
					<pre class="mono">{explained.raw}</pre>
				</details>
			)}
			{children}
		</div>
	);
}
