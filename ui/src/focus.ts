import type { RefObject } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";

/**
 * Moves the focus once the next render is in place, to a control named by its
 * `data-action`. A control that is replaced takes the focus with it, and the
 * browser then drops it on the page, where a keyboard has to start over.
 */
export function useFocusNext(root: RefObject<HTMLElement | null>): (action: string) => void {
	const next = useRef<string | null>(null);
	useLayoutEffect(() => {
		if (next.current === null) return;
		root.current?.querySelector<HTMLElement>(`[data-action="${next.current}"]`)?.focus();
		next.current = null;
	});
	return (action) => {
		next.current = action;
	};
}
