import type { App } from "@modelcontextprotocol/ext-apps";

/** What the model should know about this card, one sentence each. Null is nothing to say. */
export type Facts = { wallet?: string | null; swap?: string | null; quote?: string | null };

/**
 * Keeps the model's picture of this card in step with it.
 *
 * A host holds only the last update it was sent, so each one carries every
 * fact. Sent one at a time, the balance refresh after a swap erased the
 * sentence saying that the swap had settled.
 *
 * Fire and forget: a host that refuses these must not break the card.
 */
export function modelContext(app: App): (change: Facts) => void {
	const facts: Facts = {};
	let sent = "";
	return (change) => {
		Object.assign(facts, change);
		const text = [facts.wallet, facts.swap, facts.quote].filter(Boolean).join("\n");
		if (text === sent) return;
		sent = text;
		void app.updateModelContext({ content: [{ type: "text", text }] }).catch(() => {});
	};
}
