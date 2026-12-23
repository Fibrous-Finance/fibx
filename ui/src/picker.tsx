import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { App } from "@modelcontextprotocol/ext-apps";
import { ErrorDetails } from "./error-details.js";
import { explainError, type Explained } from "./errors.js";
import { callJson } from "./rpc.js";
import { filterTokens, orderTokens } from "./tokens.js";
import type { TokenInfo, TokenList } from "./types.js";

// One fetch per chain for the widget's life: the list does not change while a
// card is open, and the picker opens more than once. Keyed by `App` so that it
// belongs to one host session.
const caches = new WeakMap<App, Map<string, TokenInfo[]>>();
function cacheFor(app: App): Map<string, TokenInfo[]> {
	let c = caches.get(app);
	if (!c) {
		c = new Map();
		caches.set(app, c);
	}
	return c;
}

export function TokenPicker({
	app,
	chain,
	exclude,
	announce,
	onPick,
	onClose,
}: {
	app: App;
	chain: string;
	exclude?: string;
	announce: (text: string) => void;
	onPick: (t: TokenInfo) => void;
	onClose: () => void;
}) {
	const cache = cacheFor(app);
	const [all, setAll] = useState<TokenInfo[] | null>(cache.get(chain) ?? null);
	const [query, setQuery] = useState("");
	const [error, setError] = useState<Explained | null>(null);
	// The header can change chain while this is open, and the first chain's list
	// can then arrive last. Unmounting counts as asking for nothing.
	const newestLoad = useRef(0);

	useEffect(() => {
		const request = ++newestLoad.current;
		const cached = cache.get(chain);
		setError(null);
		setAll(cached ?? null);
		if (!cached) {
			callJson<TokenList>(app, "list_tokens", { chain })
				.then(({ tokens }) => {
					const ordered = orderTokens(tokens, chain);
					cache.set(chain, ordered);
					if (request === newestLoad.current) setAll(ordered);
				})
				.catch((e: unknown) => {
					if (request === newestLoad.current) setError(explainError(e));
				});
		}
		return () => {
			newestLoad.current += 1;
		};
	}, [app, chain]);

	// Not `autofocus`: browsers block that in a cross-origin frame, which is where
	// every host puts this.
	const search = useRef<HTMLInputElement>(null);
	useLayoutEffect(() => search.current?.focus(), []);

	const shown = all
		? filterTokens(all, query).filter((t) => t.symbol.toUpperCase() !== exclude?.toUpperCase())
		: [];
	const nothing = all && shown.length === 0 ? `No token matches "${query}".` : null;
	useEffect(() => {
		if (nothing) announce(nothing);
	}, [nothing]);

	return (
		<div
			class="picker"
			role="dialog"
			aria-label="Choose a token"
			onKeyDown={(e) => {
				if (e.key !== "Escape") return;
				e.preventDefault();
				onClose();
			}}
		>
			<div class="row">
				<input
					ref={search}
					type="search"
					class="mono"
					placeholder="Search by symbol or name"
					aria-label="Search tokens by symbol or name"
					value={query}
					onInput={(e) => setQuery(e.currentTarget.value)}
				/>
				<button class="ghost" data-action="close" onClick={onClose} aria-label="Close">
					<span aria-hidden="true">×</span>
				</button>
			</div>
			{error && <ErrorDetails explained={error} />}
			{!all && !error && <p class="muted">loading tokens…</p>}
			{nothing && <p class="muted">{nothing}</p>}
			<ul class="token-list">
				{shown.map((t) => (
					<li key={t.address}>
						<button class="token-row" data-token={t.symbol} onClick={() => onPick(t)}>
							<span class="mono">{t.symbol}</span>
							<span class="muted">{t.name}</span>
						</button>
					</li>
				))}
			</ul>
		</div>
	);
}
