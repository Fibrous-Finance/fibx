import type { ComponentChildren } from "preact";

const focus = (el: HTMLElement | null) => el?.focus();

/**
 * Stands where a control was that this host turned out not to allow, and says
 * so. It takes the focus the control had, which would otherwise drop to the top
 * of the page.
 */
export function Refused({ children }: { children: ComponentChildren }) {
	return (
		<span class="muted" tabIndex={-1} ref={focus}>
			{children}
		</span>
	);
}
