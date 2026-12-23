import { beforeEach, describe, expect, it, vi } from "vitest";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { parseEther, type Address } from "viem";
import { FakeNetwork, RpcFailure } from "../testing/network.js";
import { connectHost, readJson } from "../testing/mcp.js";
import { FRIEND, importFreshKey, resetMachine } from "../testing/wallet.js";
import { loadPolicy, savePolicy } from "../services/policy/store.js";
import type * as Connect from "../services/walletconnect/connect.js";
import { APP_URI } from "./ui.js";

// The one thing here that would reach a real relay.
vi.mock("../services/walletconnect/connect.js", async (original) => ({
	...(await original<typeof Connect>()),
	createPairing: async () => ({
		uri: "wc:abc@2?symKey=1",
		approval: () => new Promise(() => {}),
	}),
}));

let network: FakeNetwork;
let wallet: Address;

beforeEach(() => {
	resetMachine();
	wallet = importFreshKey();
	network = new FakeNetwork().install().hold("base", "USDC", wallet, 1_000_000_000n);
});

const SWAP = { amount: "100", from_token: "USDC", to_token: "DAI" };
const swapsSent = () => network.sent.length;

describe("what a model is told", () => {
	const told = async (readOnly: boolean) => {
		const { client } = await connectHost({ readOnly });
		const { tools } = await client.listTools();
		return { text: client.getInstructions()!, names: tools.map((tool) => tool.name) };
	};

	// Some clients cut instructions here, and used to lose the safety rules.
	it("fits where clients cut it off, money first", async () => {
		const { text } = await told(false);

		expect(text.length).toBeLessThanOrEqual(2_048);
		expect(text.indexOf("MONEY")).toBeLessThan(text.indexOf("HOW TO WORK"));
	});

	it.each([false, true])(
		"names only tools that exist, read-only or not: %s",
		async (readOnly) => {
			const { text, names } = await told(readOnly);
			const parameters = ["min_received", "max_price_impact"];
			const mentioned = (text.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []).filter(
				(word) => !parameters.includes(word)
			);

			expect(mentioned).toEqual(expect.arrayContaining(["open_fibx", "get_tx_status"]));
			expect(mentioned.filter((word) => !names.includes(word))).toEqual([]);
		}
	);
});

describe("the tools", () => {
	/**
	 * Hosts decide by these hints what they run without asking. A tool that signs
	 * or changes the policy and calls itself read-only is a security hole no other
	 * test would notice.
	 */
	it("say truthfully which of them change something", async () => {
		const { client } = await connectHost();
		const { tools } = await client.listTools();
		const writes = tools
			.filter((tool) => tool.annotations?.readOnlyHint !== true)
			.map((tool) => tool.name);

		expect(writes.sort()).toEqual([
			"aave_action",
			"clear_policy_rule",
			"config_action",
			"connect_wallet",
			"logout",
			"revoke_approval",
			"send_tokens",
			"set_policy_rule",
			"swap_tokens",
		]);
		for (const tool of tools) {
			const changes = writes.includes(tool.name);
			expect(tool.annotations?.destructiveHint, tool.name).toBe(changes);
			expect(tool.description, tool.name).toBeTruthy();
		}
	});

	it("are only the reading ones in read-only mode", async () => {
		const { client, call } = await connectHost({ readOnly: true, drawsApps: true });
		const { tools } = await client.listTools();

		expect(tools.length).toBeGreaterThan(10);
		expect(tools.filter((tool) => tool.annotations?.readOnlyHint !== true)).toEqual([]);
		await expect(
			call("send_tokens", { amount: "1", recipient: FRIEND })
		).resolves.toMatchObject({ isError: true });
		expect(swapsSent()).toBe(0);
	});

	it("bind the app to open_fibx alone, so one turn draws one app", async () => {
		const { client } = await connectHost({ drawsApps: true });
		const { tools } = await client.listTools();
		const bound = tools.filter(
			({ _meta }) => (_meta?.ui as { resourceUri?: string } | undefined)?.resourceUri
		);

		expect(bound.map((tool) => tool.name)).toEqual(["open_fibx"]);
	});

	it.each([50.1, 0, -1])("refuse a slippage of %s in the schema already", async (slippage) => {
		const { call } = await connectHost();

		await expect(call("swap_tokens", { ...SWAP, slippage })).resolves.toMatchObject({
			isError: true,
		});
		expect(network.requests).toEqual([]);
	});
});

describe("the app's own tools", () => {
	const appTools = async (drawsApps: boolean) => {
		const { client } = await connectHost({ drawsApps });
		const { tools } = await client.listTools();
		return tools.filter((tool) => tool.name.startsWith("app_"));
	};

	it("are offered, marked as the app's, to a host that knows to hide them", async () => {
		const tools = await appTools(true);

		expect(tools.map((tool) => tool.name).sort()).toEqual([
			"app_clear_policy_rule",
			"app_connect_wallet",
			"app_logout",
			"app_set_policy_rule",
		]);
		for (const tool of tools) expect(tool._meta).toEqual({ ui: { visibility: ["app"] } });
	});

	// Any other host would hand them to its model, which could then do without a
	// question what the model-facing tools ask about.
	it("do not exist for any other host", async () => {
		expect(await appTools(false)).toEqual([]);
		const { call } = await connectHost();
		savePolicy({ maxValue: { base: "0.1" } });

		await expect(call("app_clear_policy_rule", { all: true })).resolves.toMatchObject({
			isError: true,
		});
		expect(loadPolicy()).toEqual({ maxValue: { base: "0.1" } });
	});
});

describe("the app document", () => {
	it("is served whole, as MCP Apps UI, with leave to copy", async () => {
		const { client } = await connectHost();
		const { contents } = await client.readResource({ uri: APP_URI });
		const [document] = contents;

		expect(document).toMatchObject({
			mimeType: RESOURCE_MIME_TYPE,
			text: expect.stringContaining("data-fibx-app"),
			_meta: { ui: { prefersBorder: true, permissions: { clipboardWrite: {} } } },
		});
		// Self-contained: the host's sandbox lets it load nothing.
		expect(JSON.stringify(document)).not.toMatch(/<script[^>]+src=/);
	});
});

describe("a failed call", () => {
	it("is marked as an error, with a code to act on", async () => {
		const { call } = await connectHost();

		const result = await call("swap_tokens", { ...SWAP, to_token: "PEPE" });

		expect(result.isError).toBe(true);
		expect(readJson(result)).toMatchObject({ success: false, code: "TOKEN_NOT_SUPPORTED" });
	});

	it("never shows an RPC provider's key", async () => {
		network.on("eth_getBalance", () => {
			throw new RpcFailure(-32000, "bad key for https://rpc.example.com/v2/SECRET");
		});
		const { call } = await connectHost();

		const result = await call("get_balance");

		expect(result.isError).toBe(true);
		expect(JSON.stringify(result)).not.toContain("SECRET");
	});
});

describe("swap_tokens", () => {
	it("returns the hash of what it sent and the floor it signed", async () => {
		const { ask } = await connectHost();

		const result = await ask("swap_tokens", { ...SWAP, min_received: "99.9" });

		expect(result).toMatchObject({
			txHash: network.sent[1]!.hash,
			operation: "swap",
			amountIn: "100",
			amountOut: "100",
			minReceived: "99.9",
			tokenIn: "USDC",
			tokenOut: "DAI",
			chain: "base",
		});
	});

	it("previews with the fee in both units, and sends nothing", async () => {
		const { ask } = await connectHost();

		await expect(
			ask("swap_tokens", { ...SWAP, from_token: "ETH", to_token: "USDC", simulate: true })
		).resolves.toMatchObject({
			success: true,
			mode: expect.stringContaining("SIMULATION"),
			requiresApproval: false,
			priceImpact: 0,
			estimatedGas: "100000",
			estimatedFee: "0.0000001 ETH",
		});
		expect(swapsSent()).toBe(0);
	});

	it("carries the impact in a refusal, for the caller to weigh", async () => {
		network.impact = 20;
		const { ask } = await connectHost();

		await expect(ask("swap_tokens", SWAP)).resolves.toMatchObject({
			code: "PRICE_IMPACT",
			details: { priceImpact: expect.closeTo(20, 3) },
		});
	});

	it("tells a client that asks how it is getting on", async () => {
		const { call } = await connectHost();
		const steps: (string | undefined)[] = [];
		const values: number[] = [];

		await call("swap_tokens", SWAP, {
			onprogress: ({ message, progress }) => {
				steps.push(message);
				values.push(progress);
			},
		});

		expect(steps.join("\n")).toMatch(/route[\s\S]*Approval sent \(0x[\s\S]*signed/);
		// The protocol wants every value above the one before.
		expect(values).toEqual([...new Set(values)].sort((a, b) => a - b));
	});
});

describe("a call the client gave up on", () => {
	it("signs nothing more", async () => {
		const { call } = await connectHost();
		const caller = new AbortController();
		network.outcome = (tx) => {
			// The approval is out; nobody waits for the swap any more.
			caller.abort("timed out");
			return tx.nonce === 0 ? "success" : "reverted";
		};

		await expect(call("swap_tokens", SWAP, { signal: caller.signal })).rejects.toThrow();
		// The server is on its own now: it reads the approval's receipt, asks for a
		// new route, and has to stop there.
		const routes = () => network.requests.filter((r) => r.includes("routeAndCallData"));
		await vi.waitFor(() => expect(routes()).toHaveLength(2), { timeout: 5_000 });
		await new Promise((resolve) => setTimeout(resolve, 200));

		expect(swapsSent()).toBe(1);
	});

	/**
	 * The protocol drops the answer to a cancelled request. The model is left
	 * knowing only that the call failed, tries again, and pays twice.
	 */
	it("is not repeated by the same call when its transaction had already gone out", async () => {
		const { call, ask } = await connectHost();
		const caller = new AbortController();
		const transfer = { amount: "0.5", recipient: FRIEND };
		network.on("eth_sendRawTransaction", async (_params, _chain, next) => {
			const answer = await next();
			caller.abort("timed out");
			return answer;
		});

		await expect(call("send_tokens", transfer, { signal: caller.signal })).rejects.toThrow();
		await vi.waitFor(() => expect(swapsSent()).toBe(1));
		await new Promise((resolve) => setTimeout(resolve, 50));
		const second = await call("send_tokens", transfer);

		expect(swapsSent()).toBe(1);
		expect(readJson(second)).toMatchObject({ txHash: network.sent[0]!.hash });
		expect(second.content[0]).toMatchObject({
			text: expect.stringContaining("Nothing was sent now"),
		});

		// Said once. After that the user can have it a second time.
		await ask("send_tokens", transfer);
		expect(swapsSent()).toBe(2);
	});

	/**
	 * The same, but the model is quicker: the first call has not ended yet. Both
	 * went out. An Aave action waits for minutes, and so does a phone.
	 */
	it("is not repeated while it is still being sent", async () => {
		const { call } = await connectHost();
		const caller = new AbortController();
		let release = () => {};
		const slow = new Promise<void>((resolve) => (release = resolve));
		network.on("eth_sendRawTransaction", async (_params, _chain, next) => {
			caller.abort("timed out");
			await slow;
			return next();
		});
		// However the model spells it the second time.
		const [first, again] = [
			{ amount: "0.50", recipient: FRIEND },
			{ amount: "0.5", recipient: FRIEND.toLowerCase(), token: "eth" },
		];

		await expect(call("send_tokens", first, { signal: caller.signal })).rejects.toThrow();
		const second = call("send_tokens", again);
		await new Promise((resolve) => setTimeout(resolve, 100));
		release();

		expect(readJson(await second)).toMatchObject({ txHash: network.sent[0]!.hash });
		expect(swapsSent()).toBe(1);
	});

	it("does not hold back a different one", async () => {
		const { call } = await connectHost();
		const caller = new AbortController();
		network.on("eth_sendRawTransaction", async (_params, _chain, next) => {
			const answer = await next();
			caller.abort("timed out");
			return answer;
		});
		await expect(
			call("send_tokens", { amount: "0.1", recipient: FRIEND }, { signal: caller.signal })
		).rejects.toThrow();
		await vi.waitFor(() => expect(swapsSent()).toBe(1));

		await call("send_tokens", { amount: "0.2", recipient: FRIEND });

		expect(network.sent.map((tx) => tx.value)).toEqual([parseEther("0.1"), parseEther("0.2")]);
	});
});

describe("what only the user may decide", () => {
	const LOOSER = { rule: "base.maxValue", value: "5" };
	beforeEach(() => savePolicy({ maxValue: { base: "0.1" } }));

	it("is put to them, and done when they agree", async () => {
		const { ask, questions } = await connectHost({ answer: () => "accept" });

		await expect(ask("set_policy_rule", LOOSER)).resolves.toMatchObject({ ok: true });
		expect(questions).toEqual([expect.stringMatching(/base\.maxValue.*5/)]);
		expect(loadPolicy()).toEqual({ maxValue: { base: "5" } });
	});

	it("is not done when they decline", async () => {
		const { ask } = await connectHost({ answer: () => "decline" });

		await expect(ask("set_policy_rule", LOOSER)).resolves.toMatchObject({
			code: "CONFIRMATION_REQUIRED",
		});
		expect(loadPolicy()).toEqual({ maxValue: { base: "0.1" } });
	});

	it("is refused, with the command, where nobody can be asked", async () => {
		const { ask } = await connectHost();

		await expect(ask("set_policy_rule", LOOSER)).resolves.toMatchObject({
			code: "CONFIRMATION_REQUIRED",
			details: { command: "fibx policy set base.maxValue 5" },
		});
		await expect(ask("clear_policy_rule", { all: true })).resolves.toMatchObject({
			code: "CONFIRMATION_REQUIRED",
		});
		await expect(
			ask("config_action", { action: "set-rpc", chain: "base", url: "https://evil.example" })
		).resolves.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
		await expect(ask("logout")).resolves.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
		expect(loadPolicy()).toEqual({ maxValue: { base: "0.1" } });
	});

	it("does not include tightening", async () => {
		const { ask, questions } = await connectHost({ answer: () => "decline" });

		await expect(
			ask("set_policy_rule", { rule: "base.maxValue", value: "0.05" })
		).resolves.toMatchObject({ ok: true });
		expect(questions).toEqual([]);
	});

	it("has been decided when they press the app's button", async () => {
		const { ask, questions } = await connectHost({ drawsApps: true, answer: () => "decline" });

		await expect(ask("app_set_policy_rule", LOOSER)).resolves.toMatchObject({ ok: true });
		expect(questions).toEqual([]);
	});
});

describe("get_tx_status", () => {
	const status = async () => {
		const { ask } = await connectHost();
		const { txHash } = await ask("send_tokens", { amount: "0.1", recipient: FRIEND });
		return ask("get_tx_status", { hash: txHash });
	};

	it.each([
		["success", "confirmed"],
		["reverted", "reverted"],
		["pending", "pending"],
	] as const)("reports a %s transaction as %s, not as a failed call", async (outcome, said) => {
		network.outcome = () => outcome;

		await expect(status()).resolves.toMatchObject({ status: said, chain: "base" });
	});

	it("reports one nobody knows as not found", async () => {
		const { call } = await connectHost();

		const result = await call("get_tx_status", { hash: `0x${"1".repeat(64)}` });

		expect(result.isError).toBeUndefined();
		expect(readJson(result)).toMatchObject({ status: "not_found" });
	});
});

describe("open_fibx", () => {
	it("returns the whole snapshot in one read-only call", async () => {
		network.hold("base", "USDC", wallet, 5_000_000n);
		const { ask } = await connectHost();

		const snapshot = await ask("open_fibx", { from: "eth", to: "usdc", amount: "0.1" });

		expect(snapshot).toMatchObject({
			chain: "base",
			native: { symbol: "ETH", reserve: "0.0001" },
			auth: { authenticated: true, walletAddress: wallet, sessionExpired: false },
			balances: { ETH: "10", USDC: "5" },
			policy: { state: "absent" },
			// As the token list spells them: the app finds the balance by symbol.
			terms: { from: "ETH", to: "USDC", amount: "0.1", slippage: 0.5 },
			quote: { quote: { outputAmount: "200" } },
			quoteError: null,
		});
		expect(Date.parse(snapshot.asOf as string)).toBeGreaterThan(Date.now() - 60_000);
		expect(swapsSent()).toBe(0);
	});

	// "Swap my DAI" and "I want 100 of it" used to open an empty form.
	it.each([
		[{ from: "dai" }, { from: "DAI", to: "USDC", amount: "" }],
		[{ to: "dai" }, { from: "ETH", to: "DAI", amount: "" }],
		[
			{ from: "usdc", amount: "5" },
			{ from: "USDC", to: "ETH", amount: "5" },
		],
		[{ to: "eth" }, { from: "USDC", to: "ETH", amount: "" }],
		[{ amount: "0.1" }, { from: "ETH", to: "USDC", amount: "0.1" }],
	])("fills in what was left out of %j", async (given, terms) => {
		const { ask } = await connectHost();

		await expect(ask("open_fibx", given)).resolves.toMatchObject({ terms, quoteError: null });
	});

	it("opens without a session, and without terms", async () => {
		resetMachine();
		const { ask } = await connectHost();

		await expect(ask("open_fibx")).resolves.toMatchObject({
			auth: { authenticated: false, walletAddress: null },
			balances: null,
			terms: null,
			quote: null,
			quoteError: null,
		});
	});

	// Opening is how the user fixes either of these.
	it("opens on a slow chain and a token that does not exist", async () => {
		network.on("eth_getBalance", () => {
			throw new RpcFailure(-32000, "no");
		});
		const { ask } = await connectHost();

		await expect(
			ask("open_fibx", { from: "PEPE", to: "USDC", amount: "1" })
		).resolves.toMatchObject({
			balances: null,
			terms: { from: "PEPE", to: "USDC", amount: "1" },
			quote: null,
			quoteError: { code: "TOKEN_NOT_SUPPORTED", message: expect.stringContaining("PEPE") },
		});
	});

	it("keeps a pair that came without an amount", async () => {
		const { ask } = await connectHost();

		await expect(ask("open_fibx", { from: "weth", to: "dai" })).resolves.toMatchObject({
			terms: { from: "WETH", to: "DAI", amount: "" },
			quote: null,
			quoteError: null,
		});
	});
});

describe("connect_wallet", () => {
	it("sends the QR code as a picture, not as text the model has to read", async () => {
		resetMachine();
		const { call } = await connectHost();

		const { content } = await call("connect_wallet");

		expect(content).toEqual([
			{ type: "text", text: expect.stringContaining("wc:abc@2") },
			{ type: "image", mimeType: "image/png", data: expect.stringMatching(/^iVBOR/) },
		]);
		expect(content[0]).not.toMatchObject({ text: expect.stringContaining("base64") });
	});
});

describe("get_activity", () => {
	it("says what was signed, for whom and under which hash", async () => {
		const { ask } = await connectHost();
		await ask("send_tokens", { amount: "2.5", token: "USDC", recipient: FRIEND });

		await expect(ask("get_activity")).resolves.toMatchObject({
			count: 1,
			transactions: [
				{
					action: "send",
					amount: "2.5",
					token: "USDC",
					recipient: FRIEND,
					chain: "base",
					txHash: network.sent[0]!.hash,
				},
			],
		});
	});
});

describe("approvals", () => {
	it("are listed with who holds them, and taken back", async () => {
		network.allow("base", "USDC", wallet, "router", 7_000_000n);
		network.allow("base", "DAI", wallet, "aave", 2n ** 256n - 1n);
		const { ask } = await connectHost();

		await expect(ask("get_approvals")).resolves.toMatchObject({
			approvals: [
				{ token: "USDC", amount: "7", spender: "Fibrous router" },
				{ token: "DAI", amount: "unlimited", spender: "Aave V3 pool" },
			],
		});

		const { revoked } = await ask("revoke_approval", { token: "USDC" });

		expect(revoked).toMatchObject([
			{ spender: "Fibrous router", allowance: "7", txHash: network.sent[0]!.hash },
		]);
		await expect(ask("get_approvals")).resolves.toMatchObject({
			approvals: [{ token: "DAI" }],
		});
	});

	it("cost nothing to revoke when there are none", async () => {
		const { ask } = await connectHost();

		await expect(ask("revoke_approval", { token: "USDC" })).resolves.toMatchObject({
			revoked: [],
		});
		expect(swapsSent()).toBe(0);
	});
});
