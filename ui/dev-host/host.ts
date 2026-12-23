import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const iframe = document.getElementById("widget") as HTMLIFrameElement;
const modelOut = document.getElementById("model")!;
const callsOut = document.getElementById("calls")!;

type Json = Record<string, unknown>;

async function fixture(name: string): Promise<unknown> {
	const r = await fetch(`./fixtures/${name}.json`);
	return r.json();
}

// $ref: "file.json" or "file.json#/path/to/key". Fixtures only; not a library.
async function resolveRefs(v: unknown): Promise<unknown> {
	if (Array.isArray(v)) return Promise.all(v.map(resolveRefs));
	if (v === null || typeof v !== "object") return v;
	const o = v as Json;
	if (typeof o.$ref === "string") {
		const [file, pointer = ""] = o.$ref.split("#");
		let target = await resolveRefs(await fixture(file.replace(/\.json$/, "")));
		for (const key of pointer.split("/").filter(Boolean)) {
			target = (target as Json)[key];
		}
		return target;
	}
	const out: Json = {};
	for (const [k, val] of Object.entries(o)) out[k] = await resolveRefs(val);
	return out;
}

const load = async (name: string) => (await resolveRefs(await fixture(name))) as Json;

function radio(name: string): string {
	return (document.querySelector(`input[name=${name}]:checked`) as HTMLInputElement).value;
}
const checked = (id: string) => (document.getElementById(id) as HTMLInputElement).checked;
const chosen = (id: string) => (document.getElementById(id) as HTMLSelectElement).value;

/** A tool's answer, with `isError` where the server would set it. */
function wrap(body: Json): CallToolResult {
	return {
		content: [{ type: "text", text: JSON.stringify(body) }],
		...(body.success === false ? { isError: true } : {}),
	};
}

async function answer(name: string, args: Json): Promise<CallToolResult> {
	if (chosen("mode") === "live") {
		const r = await fetch("http://localhost:7331/call", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name, arguments: args }),
		});
		// Nothing about this body is guaranteed: the bridge refuses an
		// unrelayable tool with a 403, and a dead bridge answers with
		// whatever the browser makes of a failed request. Check for the one
		// field the widget reads before passing it off as a CallToolResult.
		const body: unknown = await r.json().catch(() => null);
		if (
			body !== null &&
			typeof body === "object" &&
			Array.isArray((body as CallToolResult).content)
		) {
			return body as CallToolResult; // the CallToolResult, verbatim
		}
		return wrap({
			success: false,
			error: `the dev bridge answered ${r.status} with no content`,
		});
	}
	return wrap(await pretend(name, args));
}

/** What the server would know between calls. Set afresh on every reload. */
let session: Json = {};
let policy: Json = {};
let looks = 0;
/** The swap whose answer was withheld, as the server's record has it. It outlives a reload. */
let lost: Json | null = null;

/** A key that was imported beside the card, and signs from then on. */
const IMPORTED = {
	walletAddress: "0x7099000000000000000000000000000000001111",
	sessionType: "private-key",
};

/** What the server says to a card that still shows the session before that one. */
function refuseOutdated(args: Json): Json | null {
	if (radio("outcome") !== "another-wallet") return null;
	const { walletAddress } = IMPORTED;
	if (args.wallet === walletAddress || args.walletAddress === walletAddress) return null;
	session = { ...session, authenticated: true, ...IMPORTED };
	return args.wallet
		? {
				success: false,
				code: "WALLET_ERROR",
				error: `${walletAddress} signs now, not ${args.wallet}. Nothing was signed.`,
				details: { walletAddress },
			}
		: {
				success: false,
				code: "CONFIRMATION_REQUIRED",
				error: `The wallet on this machine has changed in the meantime, and this would have deleted the private key of ${walletAddress}, which was imported on this machine. Nothing was deleted.`,
				details: { changed: true },
			};
}

/** The server, as far as the widget can tell, with the outcome picked in the sidebar. */
async function pretend(name: string, args: Json): Promise<Json> {
	const tools = await load("tools");
	const outcome = radio("outcome");
	switch (name) {
		case "get_quote":
			return quoteFor(args);
		case "swap_tokens": {
			const refusal = refuseOutdated(args);
			if (refusal) return refusal;
			if (args.simulate) {
				if (outcome === "insufficient" || outcome === "refused") {
					return tools[outcome] as Json;
				}
				const { priceImpact } = (await quoteFor(args)).quote as Json;
				const simulated = outcome === "after-approval" ? tools.approval_only : {};
				return { ...(tools.simulation as Json), ...(simulated as Json), priceImpact };
			}
			looks = 0;
			lost = null;
			// As slow as someone reaching for their phone.
			await new Promise((resolve) => setTimeout(resolve, 1500));
			if (outcome === "lost") {
				const { txHash, explorer } = tools.broadcast as Json;
				const at = new Date().toISOString();
				const { amount, from_token: token, chain } = args;
				lost = { at, chain, action: "swap", amount, token, txHash, explorer };
				throw new Error("Request timed out");
			}
			if (outcome === "after-approval") return tools.after_approval as Json;
			return tools[outcome === "rejected" ? "rejected" : "broadcast"] as Json;
		}
		case "get_tx_status": {
			looks += 1;
			// A lost swap has been looked for already, and has had its time to land.
			const settled = (looks > 2 || lost) && outcome !== "pending";
			const status = !settled ? "pending" : outcome === "reverted" ? "reverted" : "confirmed";
			return { ...(tools.receipt as Json), status };
		}
		case "get_activity":
			// The phone answers after the first look, as if its owner had been slow.
			return { transactions: looks++ > 0 && lost ? [lost] : [] };
		case "app_connect_wallet":
			looks = 0;
			return refuseOutdated(args) ?? (tools.connect_wallet as Json);
		case "get_connect_status":
			looks += 1;
			if (looks < 3) return { status: "pending" };
			session = (await load("connected")).auth as Json;
			return { status: "connected", address: session.walletAddress };
		case "app_logout": {
			const refusal = refuseOutdated(args);
			if (refusal) return refusal;
			session = (await load("bare")).auth as Json;
			return { ok: true };
		}
		case "get_auth_status":
			return { ...session, chain: args.chain };
		case "get_balance":
			return { chain: args.chain, balances: (await load("connected")).balances };
		case "get_policy":
			return policy;
		case "app_set_policy_rule":
		case "app_clear_policy_rule": {
			const kept = ((policy.lines ?? []) as { rule: string; values: string[] }[]).filter(
				({ rule }) => !args.all && rule !== args.rule
			);
			const set = args.value
				? [{ rule: args.rule, values: String(args.value).split(",") }]
				: [];
			const lines = [...kept, ...set];
			policy =
				lines.length > 0
					? { state: "active", rules: {}, lines, path: policy.path }
					: ((await load("bare")).policy as Json);
			return { ok: true };
		}
		default:
			return (
				(tools[name] as Json | undefined) ?? { success: false, error: `no ${name} here` }
			);
	}
}

/** The quoted fixture's price, for whatever was asked. */
async function quoteFor(args: Json): Promise<Json> {
	const result = (await load("quoted")).quote as Json;
	const outputAmount = String(Number(args.amount) * 2450);
	return {
		...result,
		input: `${args.amount} ${args.from_token}`,
		output: `~${outputAmount} ${args.to_token}`,
		rate: `1 ${args.from_token} ≈ 2450 ${args.to_token}`,
		chain: args.chain,
		slippage: `${args.slippage}%`,
		quote: {
			...(result.quote as Json),
			fromToken: args.from_token,
			toToken: args.to_token,
			inputAmount: args.amount,
			outputAmount,
			minReceived: String(Number(outputAmount) * (1 - Number(args.slippage) / 100)),
			slippage: args.slippage,
			chain: args.chain,
			...impact(),
		},
	};
}

/** What the "price impact" choice makes of a quote. */
function impact(): Json {
	switch (chosen("impact")) {
		case "high":
			return { priceImpact: 17.21, usdOut: 2.03 };
		case "unknown":
			return { priceImpact: null, usdOut: null };
		default:
			return {};
	}
}

/** open_fibx's answer: the chosen fixture, taken now unless it is to look re-opened. */
async function takeSnapshot(): Promise<Json> {
	const snapshot = await load(radio("fixture"));
	const age = checked("old") ? 24 * 60 * 60_000 : 0;
	const quote = snapshot.quote as Json | null;
	if (quote) Object.assign(quote.quote as Json, impact());
	return { asOf: new Date(Date.now() - age).toISOString(), ...snapshot };
}

// The previous bridge, so a "Reload widget" click can close it before opening
// a new one. `iframe.contentWindow` is the same WindowProxy across every
// navigation of this one <iframe> element — it does not change identity the
// way `contentDocument` does — so PostMessageTransport's source check can
// never tell an old listener apart from the current one. Without closing the
// old bridge first, every past boot()'s handlers keep firing on every new
// message, and each observed effect (a model-context line, a logged call)
// multiplies once per past reload.
let currentBridge: AppBridge | null = null;

async function boot() {
	if (currentBridge) {
		await currentBridge
			.teardownResource({}, { timeout: 1000 })
			.catch((e: unknown) => console.warn("teardown:", e));
		await currentBridge.close().catch(() => {});
		currentBridge = null;
	}
	callsOut.textContent = "";
	modelOut.textContent = "";

	// The clipboard-write permission is enforced by the iframe's `allow`
	// attribute at the browser level, separate from what the bridge declares
	// in its sandbox capability below — both must agree, or the Copy button
	// vanishes into its refused sentence despite the bridge granting it.
	const grantClipboard = checked("clipboard");
	if (grantClipboard) iframe.allow = "clipboard-write";
	else iframe.removeAttribute("allow");

	iframe.src = "/dist/index.html?" + Date.now();
	await new Promise((r) => (iframe.onload = r));

	const theme = chosen("theme");
	const bridge = new AppBridge(
		null,
		{ name: "fibx-dev-host", version: "0" },
		{
			serverTools: {},
			openLinks: {},
			updateModelContext: {},
			sandbox: { permissions: grantClipboard ? { clipboardWrite: {} } : {} },
		},
		{
			hostContext: {
				toolInfo: { tool: { name: "open_fibx", inputSchema: { type: "object" } } },
				...(theme === "light" || theme === "dark" ? { theme } : {}),
			},
		}
	);

	bridge.oncalltool = async (params) => {
		callsOut.textContent += `${params.name} ${JSON.stringify(params.arguments ?? {})}\n`;
		return await answer(params.name, params.arguments ?? {});
	};
	bridge.onopenlink = async ({ url }) => {
		const ok = url.startsWith("http") || checked("wclinks");
		callsOut.textContent += `openLink ${url} → ${ok ? "ok" : "refused"}\n`;
		return ok ? {} : { isError: true };
	};
	bridge.onupdatemodelcontext = async (params) => {
		modelOut.textContent +=
			(params.content ?? []).map((c) => ("text" in c ? c.text : "")).join("\n") + "\n\n";
		return {};
	};
	bridge.oninitialized = async () => {
		switch (radio("fixture")) {
			case "cancelled":
				return bridge.sendToolCancelled({ reason: "user action" });
			case "bad-arguments":
				return bridge.sendToolResult({
					content: [
						{
							type: "text",
							text: "MCP error -32602: Input validation error: Invalid arguments for tool open_fibx",
						},
					],
					isError: true,
				});
		}
		const snapshot = await takeSnapshot();
		session = snapshot.auth as Json;
		policy = snapshot.policy as Json;
		await bridge.sendToolResult(wrap(snapshot));
	};

	await bridge.connect(new PostMessageTransport(iframe.contentWindow!, iframe.contentWindow!));
	currentBridge = bridge;
}

document.getElementById("reload")!.addEventListener("click", () => void boot());
void boot();
