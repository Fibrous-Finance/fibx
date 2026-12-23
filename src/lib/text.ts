/**
 * Text FibX did not write — token names, API error bodies, wallet messages, RPC
 * errors — on its way to a terminal or to a model.
 *
 * Control characters can drive a terminal (move the cursor, set the clipboard),
 * and bidirectional overrides can make an address read as another one. Neither
 * has a use in any of these strings.
 */
const UNPRINTABLE = /(?![\t\n])[\p{Cc}\p{Cf}]/gu;

export function plainText(text: string, maxLength = 500): string {
	const clean = text.replace(UNPRINTABLE, "").trim();
	return clean.length > maxLength ? `${clean.slice(0, maxLength)}…` : clean;
}

const URLS = /\b(?:https?|wss?):\/\/(?:\[[^\]\s]*\])?[^\s"'`<>)\]]+/gi;

/** No provider issues a shorter key, and few words in a path are this long. */
const SHORTEST_KEY = 16;

/**
 * URLs down to their origin. An RPC provider's API key sits in the path or the
 * query, and viem puts the whole URL in its error messages.
 *
 * The key also goes from the rest of the text: a gateway's error page repeats
 * the path it did not like ("Cannot POST /v2/<key>"). `asked` are the URLs a
 * text may be about without naming them.
 */
export function redactUrls(text: string, asked: readonly string[] = []): string {
	const keys = [...asked, ...(text.match(URLS) ?? [])]
		.flatMap((url) => url.split(/[/?#]/).slice(3))
		.flatMap((part) => part.split(/[^\w.~-]+/))
		.filter((word) => word.length >= SHORTEST_KEY);

	const origins = text.replace(URLS, (match) => {
		try {
			const url = new URL(match);
			const bare = url.pathname === "/" && !url.search && !url.username;
			return bare ? `${url.protocol}//${url.host}` : `${url.protocol}//${url.host}/…`;
		} catch {
			return "<url>";
		}
	});
	return keys.reduce((clean, key) => clean.replaceAll(key, "…"), origins);
}
