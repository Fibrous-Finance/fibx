import { getChainConfig } from "../../services/chain/constants.js";
import { getTokens, PRICE_MAX_AGE_MS } from "../../services/fibrous/tokens.js";
import { runCommand } from "../../lib/cli-helpers.js";
import { formatTable, outputResult, type GlobalOptions } from "../../lib/format.js";

/** Six digits of any price: a fixed number of decimals prints a memecoin's as zero. */
const usd = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	maximumSignificantDigits: 6,
});

/** `query` narrows the list to tokens whose symbol, name or address holds it. */
export async function tokensCommand(query: string | undefined, opts: GlobalOptions): Promise<void> {
	await runCommand(
		{ doing: "Fetching the token list...", failed: "Failed to fetch the token list" },
		async () => {
			const chain = getChainConfig(opts.chain);
			const wanted = query?.toLowerCase() ?? "";
			const tokens = (await getTokens(chain, PRICE_MAX_AGE_MS))
				.filter(({ symbol, name, address }) =>
					[symbol, name, address].some((text) => text.toLowerCase().includes(wanted))
				)
				.sort((a, b) => a.symbol.localeCompare(b.symbol));
			return { chain: chain.name, tokens };
		},
		({ chain, tokens }) => {
			if (opts.json) {
				outputResult({ chain, tokens }, opts);
				return;
			}
			console.log(
				`\n  ${tokens.length} ${tokens.length === 1 ? "token" : "tokens"} on ${chain}\n`
			);
			if (tokens.length === 0) return;
			const rows = tokens.map(({ symbol, name, address, price }) => [
				symbol,
				name,
				price === undefined ? "unknown" : usd.format(Number(price)),
				address,
			]);
			console.log(formatTable(["Symbol", "Name", "Price", "Address"], rows) + "\n");
		},
		opts
	);
}
