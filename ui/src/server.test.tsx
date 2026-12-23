// @vitest-environment happy-dom
import type { App } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FibxApp } from "./app.js";
import { mount } from "./test-utils.js";
import type { Snapshot } from "./types.js";

/**
 * The card on the real MCP server, with its real signer and policy; only the
 * chains, the Fibrous API and the phone are played. Every other test here
 * answers the card with what someone believed the server says.
 */

type Args = Record<string, unknown>;
type Outcome = "success" | "reverted" | "pending" | "cancelled";
interface Network {
	sent: { from: string; to: string; hash: string }[];
	/** Percent of its value a quoted swap loses. */
	impact: number;
	outcome: (tx: { to: string }) => Outcome;
	install: () => Network;
	hold: (chain: string, symbol: string, owner: string, units: bigint) => Network;
	on: (
		method: string,
		answer: (params: unknown[], chain: string, usual: () => unknown) => unknown
	) => Network;
	allow: (
		chain: string,
		symbol: string,
		owner: string,
		spender: "router",
		units: bigint
	) => Network;
	token: (chain: string, symbol: string) => { address: string };
}
/** The wallet at the other end of WalletConnect. */
interface Relay {
	init: (options: unknown) => unknown;
	/** Every request that reached the phone. */
	asked: unknown[];
	onPairing: () => Promise<readonly string[]>;
	onRequest: () => unknown;
}
type CallOptions = { signal?: AbortSignal; timeout?: number };
type HostOptions = { drawsApps: boolean; readOnly?: boolean };
interface Host {
	call: (name: string, args: Args, options?: CallOptions) => Promise<CallToolResult>;
	ask: (name: string, args: Args) => Promise<unknown>;
}

// Not static imports: TypeScript would follow them into sources that need Node's
// types, which the widget must not come to rely on. Nor vi.importActual, which
// goes around mocks: these delete the config directory, and only the mock in
// src/testing/setup.ts keeps that from being the developer's own.
const testing = "../../src/testing";
const { FakeNetwork } = (await import(`${testing}/network.js`)) as {
	FakeNetwork: new () => Network;
};
const { connectHost } = (await import(`${testing}/mcp.js`)) as {
	connectHost: (options: HostOptions) => Promise<Host>;
};
const { FakeRelay, WALLET_HASH } = (await import(`${testing}/relay.js`)) as {
	FakeRelay: new () => Relay;
	WALLET_HASH: string;
};
const {
	importFreshKey,
	importTestKey,
	resetMachine,
	WALLET: PHONE,
} = (await import(`${testing}/wallet.js`)) as {
	importFreshKey: () => string;
	importTestKey: (session: Args) => void;
	resetMachine: () => void;
	WALLET: string;
};

// The one thing here that would reach a real relay.
vi.mock("@walletconnect/sign-client", () => ({
	default: { init: (options: unknown) => relay.init(options) },
}));
// This much real code can be slow on a busy machine. Only a failure waits it out.
vi.setConfig({ testTimeout: 30_000 });

const realTimeout = setTimeout;
let network: Network;
let wallet: string;
/** One for all of them: the server keeps its connection for as long as it runs. */
const relay = new FakeRelay();
const { onPairing, onRequest } = relay;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
	resetMachine();
	wallet = importFreshKey();
	Object.assign(relay, { onPairing, onRequest });
	relay.asked.length = 0;
	network = new FakeNetwork().install().hold("base", "USDC", wallet, 500_000_000n);
});
afterEach(() => {
	vi.useRealTimers();
	document.body.innerHTML = "";
});

const until = (check: () => void) => vi.waitFor(check, { interval: 25, timeout: 20_000 });

/** A card on what open_fibx answered, then or now. */
function show(host: Host, snapshot: Snapshot) {
	const wire = {
		losesAnswerTo: "",
		/** Holds back get_auth_status, which waits for Fibrous's health check. */
		sessionIsRead: Promise.resolve(),
		/** The tools that answered, in order. */
		answered: [] as string[],
	};
	const app = {
		async callServerTool(
			{ name, arguments: given = {} }: { name: string; arguments?: Args },
			options?: CallOptions
		) {
			if (name === "get_auth_status") await wire.sessionIsRead;
			const result = await host.call(name, given, options);
			wire.answered.push(name);
			if (name === wire.losesAnswerTo && !given.simulate) {
				throw new Error("MCP error -32001: Request timed out");
			}
			return result;
		},
		updateModelContext: async () => ({}),
	};
	const m = mount(<FibxApp app={app as unknown as App} snapshot={snapshot} />);
	const primary = () => m.q<HTMLButtonElement>("button[data-action=primary]");
	return {
		...m,
		host,
		wire,
		snapshot,
		primary,
		/** Presses the primary button once it offers this and takes a press. */
		async press(intent: string) {
			await until(() => {
				expect(primary().dataset.intent).toBe(intent);
				expect(primary().getAttribute("aria-disabled")).not.toBe("true");
			});
			primary().click();
		},
		/** Presses another button once it is there. */
		pressThe: (action: string) => until(() => m.q(`[data-action=${action}]`).click()),
		offers: (intent: string) => until(() => expect(primary().dataset.intent).toBe(intent)),
		says: (text: string) => until(() => expect(m.text()).toContain(text)),
		/** The address in the header. */
		wallet: () => m.q("[data-action=wallet]").getAttribute("title"),
	};
}

/** The card as open_fibx fills it in, in a host that draws MCP Apps unless told otherwise. */
async function open(args: Args = {}, options: Partial<HostOptions> = {}) {
	const host = await connectHost({ drawsApps: true, ...options });
	return show(host, (await host.ask("open_fibx", args)) as Snapshot);
}

const USDC_TO_DAI = { from: "usdc", to: "DAI", amount: "100" };
const ETH_TO_DAI = { from: "ETH", to: "DAI", amount: "1" };

describe("a swap", () => {
	it("goes from the quote to the receipt, approval included", async () => {
		const m = await open(USDC_TO_DAI);
		await m.press("simulate");
		await m.press("swap");
		await m.offers("swap-again");
		expect(m.text()).toContain("confirmed");
		expect(network.sent).toHaveLength(2);
	});

	// The server prices it again when it runs. This used to sign whatever came out.
	it("is not sent below the floor on the card", async () => {
		const m = await open(ETH_TO_DAI);
		await m.press("simulate");
		await m.offers("swap");
		network.impact = 2;
		await m.press("swap");
		await m.says("The price moved");
		expect(m.primary().textContent).toBe("Get a new quote");
		expect(network.sent).toHaveLength(0);
	});

	it("takes a named acceptance to lose this much", async () => {
		network.impact = 20;
		const m = await open(ETH_TO_DAI);
		await m.press("accept-impact");
		await m.press("simulate");
		await m.press("swap");
		await m.offers("swap-again");
		expect(network.sent).toHaveLength(1);
	});
});

describe("an approval that goes wrong", () => {
	it.each([
		["reverted", "The approval failed"],
		["cancelled", "The approval was replaced in your wallet"],
	] satisfies [Outcome, string][])(
		"and was %s leaves the swap to be tried again",
		async (outcome, said) => {
			network.outcome = () => outcome;
			const m = await open(USDC_TO_DAI);
			await m.press("simulate");
			await m.press("swap");
			await m.offers("retry");
			expect(m.text()).toContain(said);
			expect(m.text()).not.toContain("may already have been sent");
			expect(network.sent).toHaveLength(1);
		}
	);

	// Its hash comes with an error about "a transaction", and it confirms in the end.
	it("and only took too long is told apart from the swap", async () => {
		let outcome: Outcome = "pending";
		network.outcome = () => outcome;
		const m = await open(USDC_TO_DAI);
		await m.press("simulate");
		await m.press("swap");
		await until(() => expect(network.sent).toHaveLength(1));
		await vi.advanceTimersByTimeAsync(3 * 60_000);
		await m.says("only the approval before the swap was sent, and it is still pending");
		await m.offers("check");

		outcome = "success";
		network.allow("base", "USDC", wallet, "router", 100_000_000n);
		await m.press("check");
		await m.says("The swap was not sent");
		// Three minutes on, that is a new price first.
		await m.press("retry");
		await m.press("simulate");
		await m.press("swap");
		await m.offers("swap-again");
		expect(network.sent.map(({ to }) => to)).toEqual([
			network.token("base", "USDC").address,
			expect.stringMatching(/^0x274602a9/i),
		]);
	});
});

describe("an approval that went through before a swap that did not", () => {
	it("is on the card, and is what the next try starts from", async () => {
		const m = await open(USDC_TO_DAI);
		await m.press("simulate");
		await m.offers("swap");
		network.on("eth_sendRawTransaction", async (_params, _chain, usual) => {
			const hash = await usual();
			network.impact = 2;
			return hash;
		});
		await m.press("swap");
		await m.says("The price moved");
		expect(m.text()).toContain("the router may spend 100 USDC from this wallet");
		expect(m.text()).not.toMatch(/fibx revoke|0x[0-9a-f]{64}/);

		await m.press("retry");
		await m.press("simulate");
		await m.press("swap");
		await m.offers("swap-again");
		const { address } = network.token("base", "USDC");
		expect(network.sent.filter(({ to }) => to === address)).toHaveLength(1);
	});

	// This network has no eth_simulateV1, like every endpoint for Monad.
	it("is all that was simulated where nothing can run both", async () => {
		const m = await open(USDC_TO_DAI);
		await m.press("simulate");
		await m.offers("swap");
		expect(m.text()).toContain("Only the approval could be tried out");
	});
});

describe("a session that was changed beside the card", () => {
	const signedIn = async (m: { host: Host }) =>
		(await m.host.ask("get_auth_status", {})) as { walletAddress: string; sessionType: string };
	const usePrivy = () =>
		importTestKey({ type: "privy", privateKey: undefined, walletId: "w", userJwt: "h.e30.s" });

	it("does not pay for a swap on a card that shows another wallet", async () => {
		const m = await open(ETH_TO_DAI);
		await m.press("simulate");
		await m.offers("swap");
		const other = importFreshKey();

		await m.press("swap");
		await m.says("Another wallet is connected now");
		await until(() => expect(m.wallet()).toBe(other));
		expect(network.sent).toHaveLength(0);

		await m.press("retry");
		await m.press("swap");
		await m.offers("swap-again");
		expect(network.sent.map(({ from }) => from)).toEqual([other]);
	});

	// "The wallet stays with Privy", it said, and deleted the only copy of a key.
	it("keeps a key that was imported since, until the card has shown it", async () => {
		usePrivy();
		const m = await open(ETH_TO_DAI);
		await m.says("A Privy wallet");
		const imported = importFreshKey();

		await m.pressThe("wallet");
		await m.says("The wallet stays with Privy");
		await m.pressThe("end-session");
		await m.says("This card was out of date");
		expect(await signedIn(m)).toMatchObject({ walletAddress: imported });
		await until(() => expect(m.wallet()).toBe(imported));

		await m.pressThe("wallet");
		await m.says("The imported key is deleted from this machine");
		await m.pressThe("end-session");
		await m.offers("connect");
		expect(await signedIn(m)).toMatchObject({ sessionType: null });
	});

	it("keeps it from a pairing too, on a card that shows nobody signed in", async () => {
		resetMachine();
		const m = await open(ETH_TO_DAI);
		let read = () => {};
		m.wire.sessionIsRead = new Promise((done) => (read = done));
		await m.press("connect");
		const imported = importFreshKey();
		await m.pressThe("connect");
		await until(() => expect(m.container.querySelector("[data-action=connect]")).toBeNull());
		read();
		await m.says("This card was out of date");
		expect(await signedIn(m)).toMatchObject({ walletAddress: imported });
		expect(m.wallet()).toBe(imported);
	});

	it("keeps it when it was imported with the QR code on the card", async () => {
		resetMachine();
		let approve = (_chains: readonly string[]) => {};
		relay.onPairing = () => new Promise((done) => (approve = done));
		const m = await open(ETH_TO_DAI);
		await m.press("connect");
		await m.pressThe("connect");
		await m.says("waiting for the wallet");
		const imported = importFreshKey();
		approve(["base"]);

		await m.says("The wallet did not connect");
		expect(m.text()).toContain("Nothing was deleted");
		await m.pressThe("connect");
		await m.says("This card was out of date");
		expect(await signedIn(m)).toMatchObject({ walletAddress: imported });
		await until(() => expect(m.wallet()).toBe(imported));
	});
});

/** The user's own wallet, which answers a request when the test says so. */
async function phone() {
	let approve = () => {};
	relay.onRequest = () =>
		new Promise((answer) => {
			approve = () => {
				network.on("eth_getTransactionReceipt", () => ({
					transactionHash: WALLET_HASH,
					blockNumber: "0x7",
					blockHash: WALLET_HASH,
					transactionIndex: "0x0",
					status: "0x1",
					from: PHONE,
					to: network.token("base", "WETH").address,
					gasUsed: "0x1",
					cumulativeGasUsed: "0x1",
					effectiveGasPrice: "0x1",
					logs: [],
					type: "0x2",
				}));
				answer(WALLET_HASH);
			};
		});
	const host = await connectHost({ drawsApps: true });
	await host.ask("connect_wallet", {});
	await until(async () =>
		expect(await host.ask("get_auth_status", {})).toMatchObject({ authenticated: true })
	);
	return { host, approve: () => approve() };
}

describe("a card that is opened again", () => {
	// The host took the card away with the request open on the phone. It came back
	// with "Simulate", then "Swap", and the phone asked a second time.
	it("shows the swap that still waits on the phone, which is asked once", async () => {
		resetMachine();
		const { host, approve } = await phone();
		const first = show(host, (await host.ask("open_fibx", ETH_TO_DAI)) as Snapshot);
		await first.press("simulate");
		await first.press("swap");
		await until(() => expect(relay.asked).toHaveLength(1));
		first.unmount();
		await vi.advanceTimersByTimeAsync(40_000);

		const again = show(host, first.snapshot);
		await again.offers("check");
		await again.says("still be waiting for approval in your wallet");
		const before = again.wire.answered.length;
		await again.press("check");
		await until(() => expect(again.wire.answered.length).toBeGreaterThan(before));

		approve();
		await until(async () => {
			const { transactions } = (await host.ask("get_activity", {})) as {
				transactions: { txHash?: string }[];
			};
			expect(transactions[0]?.txHash).toBe(WALLET_HASH);
		});
		await again.press("check");
		await again.offers("swap-again");
		expect(again.text()).toContain("confirmed");
		expect(relay.asked).toHaveLength(1);
	});
});

describe("a swap that the model is already making", () => {
	it("is waited for by the card, and the phone is asked once", async () => {
		resetMachine();
		const { host, approve } = await phone();
		const m = show(host, (await host.ask("open_fibx", ETH_TO_DAI)) as Snapshot);
		await m.press("simulate");
		await m.offers("swap");
		const { from: from_token, to: to_token, amount } = ETH_TO_DAI;
		const models = host.ask("swap_tokens", { from_token, to_token, amount });
		await until(() => expect(relay.asked).toHaveLength(1));

		await m.press("swap");
		await m.says("still be waiting for approval in your wallet");
		approve();
		expect(await models).toMatchObject({ txHash: WALLET_HASH });
		await m.press("check");
		await m.offers("swap-again");
		expect(m.text()).toContain("confirmed");
		expect(relay.asked).toHaveLength(1);
	});
});

describe("a swap whose answer never came", () => {
	it("is found in the server's record", async () => {
		const m = await open(ETH_TO_DAI);
		m.wire.losesAnswerTo = "swap_tokens";
		await m.press("simulate");
		await m.press("swap");
		await m.offers("swap-again");
		expect(m.text()).toContain("confirmed");
		expect(network.sent).toHaveLength(1);
	});

	// The server answers the next call for the same swap with the result nobody
	// received, also when that call only simulates. Read as a failed simulation it
	// was swept away, and the try after it paid a second time.
	it("is shown when the next card asks for the same", async () => {
		const m = await open(ETH_TO_DAI);
		const patience = new AbortController();
		network.on("eth_sendRawTransaction", async (_params, _chain, usual) => {
			const hash = await usual();
			patience.abort();
			return hash;
		});
		const swap = { from_token: "ETH", to_token: "DAI", amount: "1", chain: "base" };
		await m.host.call("swap_tokens", swap, { signal: patience.signal }).catch(() => {});
		await new Promise((finished) => realTimeout(finished, 100));

		await m.press("simulate");
		await m.offers("swap-again");
		expect(m.text()).toContain("An earlier call had already asked for exactly this swap");
		expect(m.text()).toContain("confirmed");
		expect(network.sent).toHaveLength(1);
	});
});

describe("the rest of the card", () => {
	it("sets a limit with a click, is held by it, and lifts it with another", async () => {
		const m = await open(ETH_TO_DAI);
		m.click("[data-action=toggle-policy]");
		await until(() => m.q("input[aria-label=Value]"));
		m.type("input[aria-label=Value]", "0.5");
		await until(() =>
			expect(m.q<HTMLInputElement>("input[aria-label=Value]").value).toBe("0.5")
		);
		m.click("button[type=submit]");
		await until(() => expect(m.q(".rule-name").textContent).toBe("base.maxValue"));

		await m.press("simulate");
		await m.says("Blocked by your signing policy");
		expect(m.text()).not.toContain("`fibx");

		m.click('button[aria-label="Remove base.maxValue"]');
		await m.says("none set");
		await m.press("retry");
		await m.offers("swap");
	});

	// Such a host is never offered the app's own tools, and the plain one sends
	// the picture beside its JSON.
	it("shows the QR code in a host that did not say it draws apps", async () => {
		resetMachine();
		relay.onPairing = () => new Promise(() => {});
		const m = await open({}, { drawsApps: false });
		await m.press("connect");
		await until(() => m.q("[data-action=connect]").click());
		await until(() => m.q("img.qr"));
		expect(m.q("img.qr").getAttribute("src")).toMatch(/^data:image\/png;base64,.{100}/);
		expect(m.q<HTMLTextAreaElement>("textarea").value).toMatch(/^wc:.*symKey=/);
	});

	it("says that it is read-only where the server was started so", async () => {
		const m = await open(ETH_TO_DAI, { readOnly: true });
		await m.press("simulate");
		await m.says("FibX is read-only here");
		m.click("[data-action=wallet]");
		await until(() => m.q("[data-action=end-session]").click());
		const headlines = () =>
			[...m.container.querySelectorAll("[role=alert] .pill")].map((el) => el.textContent);
		await until(() => expect(headlines()).toHaveLength(2));
		expect(new Set(headlines())).toEqual(new Set(["FibX is read-only here"]));
	});

	it("says how to get back a wallet whose session has run out", async () => {
		const claims = btoa(JSON.stringify({ exp: 1 }));
		importTestKey({
			type: "privy",
			privateKey: undefined,
			walletId: "w",
			userJwt: `h.${claims}.s`,
		});
		const m = await open(ETH_TO_DAI);
		await m.offers("connect");
		expect(m.text()).toContain("Your session has expired. Sign in again with fibx auth login");
	});
});
