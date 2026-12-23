// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	auth,
	broadcast,
	fail,
	NO_WALLET,
	openApp,
	quote,
	signed,
	simulation,
	txStatus,
	WALLET,
} from "./test-utils.js";
import type { SessionKind, Snapshot } from "./types.js";

afterEach(() => {
	vi.useRealTimers();
	document.body.innerHTML = "";
});

const CHAIN = "select[aria-label=Chain]";
const PAIRING = { uri: "wc:abc@2?symKey=1", qrDataUri: "data:image/png;base64,x", pairingId: "p" };
/** No wallet yet, and a phone that approves when the test says so. */
function signedOut() {
	const phone = { approved: false };
	return {
		phone,
		from: { auth: NO_WALLET, balances: null },
		answers: {
			app_connect_wallet: PAIRING,
			connect_wallet: PAIRING,
			get_connect_status: () => ({ status: phone.approved ? "connected" : "pending" }),
			get_auth_status: ({ chain }: Record<string, unknown>) => ({
				...(phone.approved ? auth() : NO_WALLET),
				chain,
			}),
		},
	};
}
const never = () => new Promise(() => {});

describe("the card", () => {
	it("draws a bare snapshot: header, an empty form, the policy", async () => {
		const m = await openApp({ auth: NO_WALLET, balances: null, terms: null, quote: null });
		expect(m.primary().textContent).toBe("Connect wallet");
		expect(m.field("amount")).toBe("");
		expect(m.text()).toContain("Signing policy");
		expect(m.app.calls).toEqual([]);
	});

	it("opens on a pair that came without an amount", async () => {
		const m = await openApp({
			terms: { from: "DAI", to: "WETH", amount: "", slippage: 0.5 },
			quote: null,
		});
		expect(m.q("[data-action=pick-from]").textContent).toContain("DAI");
		expect(m.q("[data-action=pick-to]").textContent).toContain("WETH");
		expect(m.intent()).toBe("enter-amount");
	});

	it("says which of the signing paths this is, and flags only the one with no other bound", async () => {
		const phone = await openApp();
		expect(phone.text()).toContain("0x0363…3d44");
		expect(phone.text()).toContain("approves on your phone");
		expect(phone.text()).not.toContain("bounded by policy only");
		phone.unmount();

		const key = await openApp({ auth: auth({ sessionType: "private-key" }) });
		expect(key.text()).toContain("bounded by policy only");
	});
});

// The form used to own these, and the shell put its own stale copy back every
// time another view had been open.
describe("the terms survive leaving the form", () => {
	it("prices a token picked on a card that opened with a quote", async () => {
		const m = await openApp();
		await m.press("[data-action=pick-to]");
		await m.press('[data-token="DAI"]');
		await m.after(500);
		expect(m.callsTo("get_quote")).toEqual([
			expect.objectContaining({ from_token: "ETH", to_token: "DAI", amount: "1" }),
		]);
		expect(m.intent()).toBe("simulate");
	});

	it("keeps a typed amount and its quote when the list is closed unused", async () => {
		const m = await openApp();
		m.type("input[data-field=amount]", "0.5");
		await m.after(500);
		await m.press("[data-action=pick-to]");
		await m.press("button[aria-label=Close]");
		expect(m.field("amount")).toBe("0.5");
		expect(m.text()).toContain("1225");
		expect(m.callsTo("get_quote")).toHaveLength(1);
	});

	it("keeps the direction it was flipped to when a token is picked", async () => {
		const m = await openApp();
		await m.press("[data-action=flip]");
		await m.after(500);
		await m.press("[data-action=pick-to]");
		// The token being sold is not offered as the one to receive.
		expect(m.container.querySelector('[data-token="USDC"]')).toBeNull();
		await m.press('[data-token="DAI"]');
		await m.after(500);
		expect(m.callsTo("get_quote").at(-1)).toMatchObject({
			from_token: "USDC",
			to_token: "DAI",
		});
	});

	it("does not loosen a tightened slippage", async () => {
		const m = await openApp({
			terms: { from: "ETH", to: "USDC", amount: "1", slippage: 3 },
			quote: quote({ slippage: 3 }),
		});
		m.type("input[data-field=slippage]", "0.1");
		await m.after(500);
		await m.press("[data-action=pick-to]");
		await m.press('[data-token="DAI"]');
		await m.after(500);
		expect(m.field("slippage")).toBe("0.1");
		expect(m.callsTo("get_quote").at(-1)).toMatchObject({ slippage: 0.1 });
	});

	it("keeps the amount and the slippage across a change of chain", async () => {
		const m = await openApp({ terms: null, quote: null });
		m.type("input[data-field=amount]", "0.5");
		m.type("input[data-field=slippage]", "0.1");
		await m.after(500);
		m.choose(CHAIN, "monad");
		await m.after(500);
		expect(m.field("amount")).toBe("0.5");
		expect(m.callsTo("get_quote").at(-1)).toEqual({
			amount: "0.5",
			from_token: "MON",
			to_token: "USDC",
			chain: "monad",
			slippage: 0.1,
		});
	});

	it("keeps the amount through pairing a wallet", async () => {
		const { phone, from, answers } = signedOut();
		const m = await openApp({ ...from, terms: null, quote: null }, answers);
		m.type("input[data-field=amount]", "0.5");
		await m.after(500);
		await m.press();
		await m.press("[data-action=connect]");
		phone.approved = true;
		await m.after(1500);
		expect(m.field("amount")).toBe("0.5");
		expect(m.intent()).toBe("simulate");
	});
});

describe("connecting", () => {
	// The approval happened. A card that still offered to connect would end that
	// session to start another.
	it("shows the wallet that connected even when its balances cannot be read", async () => {
		const { phone, from, answers } = signedOut();
		const m = await openApp(from, {
			...answers,
			get_balance: fail("FIBROUS_ERROR", "Failed to fetch balances: HTTP 502"),
		});
		await m.press("[data-action=wallet]");
		await m.press("[data-action=connect]");
		phone.approved = true;
		await m.after(1500);
		expect(m.q("[data-action=wallet]").textContent).toBe("0x0363…3d44");
		expect(m.intent()).toBe("simulate");
		expect(m.q("[role=alert]").textContent).toContain("Fibrous did not answer");
	});

	it("reads the balances of the chain selected when the approval came", async () => {
		const { phone, from, answers } = signedOut();
		const m = await openApp(
			{ ...from, terms: null, quote: null },
			{
				...answers,
				get_balance: ({ chain }: Record<string, unknown>) => ({
					balances: chain === "base" ? { USDC: "5000" } : { USDC: "1", MON: "3" },
				}),
			}
		);
		await m.press("[data-action=wallet]");
		await m.press("[data-action=connect]");
		m.choose(CHAIN, "monad");
		await m.after(100);
		phone.approved = true;
		await m.after(1000);
		expect(m.callsTo("get_balance")).toEqual([{ chain: "monad" }]);
		expect(m.text()).toContain("3 MON");
		expect(m.text()).not.toContain("5000");
	});

	it("notices an approval that came after Back was pressed", async () => {
		const { phone, from, answers } = signedOut();
		const m = await openApp(from, answers);
		await m.press("[data-action=wallet]");
		await m.press("[data-action=connect]");
		await m.press("[data-action=back]");
		phone.approved = true;
		// Asking to connect again looks first, and opens no second pairing.
		await m.press("[data-action=wallet]");
		expect(m.q("[data-action=wallet]").textContent).toBe("0x0363…3d44");
		expect(m.callsTo("app_connect_wallet")).toHaveLength(1);
	});

	// The two come back in different ways: one with an email, one from the phone.
	it.each([
		["privy", "Sign in again with fibx auth login in a terminal"],
		["walletconnect", "Your wallet is no longer connected. Connect it again here."],
	] as const)("offers to connect when a %s session has expired", async (sessionType, said) => {
		const m = await openApp({
			auth: auth({ authenticated: false, sessionExpired: true, sessionType }),
			balances: null,
		});
		expect(m.text()).toContain(said);
		expect(m.text().includes("fibx auth login")).toBe(sessionType === "privy");
		expect(m.intent()).toBe("connect");
		// Nothing is left to end, so nothing is asked.
		await m.press("[data-action=wallet]");
		expect(m.container.querySelector("[data-action=end-session]")).toBeNull();
		expect(m.container.querySelector("[data-action=connect]")).not.toBeNull();
	});

	// The session file outlives the wallet's side of a pairing, so the header still
	// has a wallet, and "Try again" could only fail again.
	it("offers to connect again when the wallet ended the pairing from its side", async () => {
		const gone = fail("SESSION_EXPIRED", "WalletConnect session is no longer active.");
		let paired = false;
		const m = await openApp(
			{},
			{
				swap_tokens: ({ simulate }: Record<string, unknown>) =>
					simulate ? simulation() : paired ? broadcast() : gone,
				app_connect_wallet: PAIRING,
				get_connect_status: () => {
					paired = true;
					return { status: "connected", address: WALLET };
				},
			}
		);
		await m.press();
		await m.press();
		expect(m.text()).toContain("WalletConnect session is no longer active.");
		expect(m.intent()).toBe("connect");
		await m.press();
		await m.press("[data-action=connect]");
		await m.after(1500);
		// The same address came back, on a new session and a new price.
		expect(m.intent()).toBe("simulate");
		await m.press();
		await m.press();
		expect(m.intent()).toBe("waiting");
	});

	it("offers to connect when the session turns out to be gone at a simulation", async () => {
		const m = await openApp(
			{},
			{
				swap_tokens: fail("SESSION_EXPIRED", "Session expired."),
				get_auth_status: auth({ authenticated: false, sessionExpired: true }),
			}
		);
		await m.press();
		expect(m.intent()).toBe("connect");
		expect(m.q("[data-action=wallet]").textContent).toBe("Connect");
	});
});

describe("ending the session", () => {
	it("asks first, and ends it on the second press", async () => {
		let session = auth();
		const m = await openApp(
			{},
			{
				get_auth_status: () => session,
				app_logout: () => {
					session = NO_WALLET;
					return { ok: true };
				},
			}
		);
		await m.press("[data-action=wallet]");
		expect(m.callsTo("app_logout")).toHaveLength(0);
		await m.press("[data-action=keep-session]");
		expect(m.container.querySelector("[data-action=end-session]")).toBeNull();

		await m.press("[data-action=wallet]");
		await m.press("[data-action=end-session]");
		expect(m.callsTo("app_logout")).toHaveLength(1);
		expect(m.q("[data-action=wallet]").textContent).toBe("Connect");
	});

	// session.json is that key, and may be its only copy.
	it("says that an imported key is deleted, and says it of no other session", async () => {
		const key = await openApp({ auth: auth({ sessionType: "private-key" }) });
		await key.press("[data-action=wallet]");
		expect(key.text()).toContain("The imported key is deleted from this machine");
		key.unmount();

		const phone = await openApp();
		await phone.press("[data-action=wallet]");
		expect(phone.text()).not.toContain("deleted");
	});

	it("uses the model's tool where the app has none of its own", async () => {
		const m = await openApp({}, { logout: { ok: true } });
		await m.press("[data-action=wallet]");
		await m.press("[data-action=end-session]");
		expect(m.callsTo("app_logout")).toHaveLength(1);
		expect(m.callsTo("logout")).toHaveLength(1);
	});

	it("reports a sign-out that failed, over a header that shows what is so", async () => {
		const m = await openApp({}, { app_logout: fail("WALLET_ERROR", "Could not delete it.") });
		await m.press("[data-action=wallet]");
		await m.press("[data-action=end-session]");
		expect(m.text()).toContain("Could not delete it.");
		expect(m.q("[data-action=wallet]").textContent).toBe("0x0363…3d44");
		expect(m.callsTo("logout")).toHaveLength(0);
	});
});

// Two cards in one conversation, or a terminal beside it.
describe("a session that was changed elsewhere", () => {
	const OTHER = "0x7099000000000000000000000000000000001111";

	/** The server, and the wallet that signs there now. */
	function machine() {
		const now = { wallet: WALLET, type: "walletconnect" as SessionKind };
		return {
			now,
			answers: {
				get_auth_status: () => auth({ walletAddress: now.wallet, sessionType: now.type }),
				swap_tokens: ({ wallet, simulate }: Record<string, unknown>) => {
					if (wallet === now.wallet) return simulate ? simulation() : broadcast();
					const said = `${now.wallet} signs now, not ${String(wallet)}. Nothing was signed.`;
					return fail("WALLET_ERROR", said, { walletAddress: now.wallet });
				},
			},
		};
	}
	/** An imported key took its place, and the server deletes none that is not shown. */
	const keyIsKept = fail("CONFIRMATION_REQUIRED", "It is not the session you showed.", {
		changed: true,
	});

	it("is told with every call which wallet is to pay", async () => {
		const m = await openApp();
		await m.press();
		await m.press();
		expect(m.callsTo("swap_tokens").map(({ wallet }) => wallet)).toEqual([WALLET, WALLET]);
	});

	// The older card said "approves on your phone" while an imported key paid.
	it.each([
		["Simulate", 0],
		["Swap", 1],
	])(
		"does not pay for this card's %s, which then starts from a simulation",
		async (_on, steps) => {
			const { now, answers } = machine();
			const m = await openApp({}, answers);
			for (let step = 0; step < steps; step += 1) await m.press();
			Object.assign(now, { wallet: OTHER, type: "private-key" });

			await m.press();
			expect(m.swaps().filter(({ wallet }) => wallet === OTHER)).toHaveLength(0);
			expect(m.q("[role=alert]").textContent).toContain("Another wallet is connected now");
			expect(m.q("[role=alert]").textContent).toContain("0x0363…3d44");
			expect(m.q("[data-action=wallet]").textContent).toBe("0x7099…1111");
			expect(m.text()).toContain("bounded by policy only");
			expect(m.field("amount")).toBe("1");

			await m.press();
			expect(m.callsTo("swap_tokens").at(-1)).toMatchObject({
				wallet: OTHER,
				simulate: true,
			});
			await m.press();
			expect(m.swaps().at(-1)).toMatchObject({ wallet: OTHER });
		}
	);

	it("is not ended by a question that was about another one", async () => {
		const { now, answers } = machine();
		const m = await openApp({}, { ...answers, app_logout: keyIsKept });
		await m.press();
		expect(m.intent()).toBe("swap");
		await m.press("[data-action=wallet]");
		expect(m.text()).toContain("Your wallet is disconnected");
		Object.assign(now, { wallet: OTHER, type: "private-key" });

		await m.press("[data-action=end-session]");
		expect(m.callsTo("app_logout")).toEqual([
			{ walletAddress: WALLET, sessionType: "walletconnect" },
		]);
		expect(m.container.querySelector("[data-action=end-session]")).toBeNull();
		expect(m.q("[role=alert]").textContent).toContain("This card was out of date");
		expect(m.q("[data-action=wallet]").textContent).toBe("0x7099…1111");
		expect(m.field("amount")).toBe("1");
		// What passed before was for the other session.
		expect(m.intent()).toBe("simulate");
	});

	// The same address, but nobody is asked any more before it signs.
	it("needs a new simulation also when only its kind changed", async () => {
		const { now, answers } = machine();
		const m = await openApp({}, { ...answers, app_logout: keyIsKept });
		await m.press();
		now.type = "private-key";
		await m.press("[data-action=wallet]");
		await m.press("[data-action=end-session]");
		expect(m.text()).toContain("bounded by policy only");
		expect(m.intent()).toBe("simulate");
	});

	// The header has it, and the simulation that is still on the card was for another.
	it("needs one of its own however it got onto the card", async () => {
		const { now, answers } = machine();
		const lost = () => {
			throw new Error("MCP error -32001: Request timed out");
		};
		const m = await openApp({}, { ...answers, app_logout: lost });
		await m.press();
		Object.assign(now, { wallet: OTHER, type: "private-key" });
		await m.press("[data-action=wallet]");
		await m.press("[data-action=end-session]");
		expect(m.q("[data-action=wallet]").textContent).toBe("0x7099…1111");

		await m.press();
		expect(m.swaps()).toHaveLength(0);
		expect(m.intent()).toBe("simulate");
	});

	it("is not replaced by a wallet that is paired on a card without one", async () => {
		const { now, answers } = machine();
		let imported = false;
		const m = await openApp(
			{ auth: NO_WALLET, balances: null },
			{
				...answers,
				get_auth_status: () => (imported ? answers.get_auth_status() : NO_WALLET),
				app_connect_wallet: keyIsKept,
			}
		);
		await m.press("[data-action=wallet]");
		Object.assign(now, { wallet: OTHER, type: "private-key" });
		imported = true;

		await m.press("[data-action=connect]");
		expect(m.callsTo("app_connect_wallet")).toEqual([
			{ walletAddress: null, sessionType: null },
		]);
		expect(m.container.querySelector("[data-action=connect]")).toBeNull();
		expect(m.q("[role=alert]").textContent).toContain("This card was out of date");
		expect(m.q("[data-action=wallet]").textContent).toBe("0x7099…1111");
		expect(m.field("amount")).toBe("1");
	});

	// The key is gone from this machine, the card has not read that yet, and it may
	// be back by the time the button is pressed. Nothing there says that it goes.
	it("is never given up by connecting a wallet when it is an imported key", async () => {
		const { now, answers } = machine();
		now.type = "private-key";
		const m = await openApp(
			{ auth: auth({ sessionType: "private-key" }) },
			{
				get_auth_status: () => new Promise(() => {}),
				swap_tokens: fail("NOT_AUTHENTICATED", "Not authenticated."),
				app_connect_wallet: keyIsKept,
			}
		);
		await m.press();
		expect(m.intent()).toBe("connect");
		await m.press();
		await m.press("[data-action=connect]");
		expect(m.callsTo("app_connect_wallet")).toEqual([
			{ walletAddress: null, sessionType: null },
		]);
		expect(answers.get_auth_status().walletAddress).toBe(WALLET);
	});

	it("names the expired session it shows when another is to replace it", async () => {
		const expired = auth({ authenticated: false, sessionExpired: true, sessionType: "privy" });
		const m = await openApp({ auth: expired, balances: null }, { app_connect_wallet: PAIRING });
		await m.press("[data-action=wallet]");
		await m.press("[data-action=connect]");
		expect(m.callsTo("app_connect_wallet")).toEqual([
			{ walletAddress: WALLET, sessionType: "privy" },
		]);
	});

	it("takes back a question about the session before it", async () => {
		const { now, answers } = machine();
		const m = await openApp({}, answers);
		await m.press("[data-action=wallet]");
		Object.assign(now, { wallet: OTHER, type: "private-key" });
		m.choose(CHAIN, "monad");
		await m.after();
		expect(m.q("[data-action=wallet]").textContent).toBe("0x7099…1111");
		expect(m.container.querySelector("[data-action=end-session]")).toBeNull();
		expect((document.activeElement as HTMLElement).dataset.action).toBe("wallet");
	});
});

// A pairing takes minutes. What it called back with was drawn before them, and
// the price it then asked for was for the chain of that time.
it("prices the chain on screen after pairing the same wallet again", async () => {
	let paired = false;
	const m = await openApp(
		{ terms: { from: "USDC", to: "WETH", amount: "5", slippage: 0.5 }, quote: null },
		{
			swap_tokens: () => (paired ? simulation() : fail("SESSION_EXPIRED", "It is gone.")),
			app_connect_wallet: PAIRING,
			get_connect_status: () => ({ status: paired ? "connected" : "pending" }),
		}
	);
	await m.press();
	await m.press();
	await m.press("[data-action=connect]");
	m.choose(CHAIN, "monad");
	await m.after(1000);
	paired = true;
	await m.after(1500);
	expect(m.callsTo("get_quote").at(-1)).toMatchObject({ chain: "monad", from_token: "MON" });
	await m.press();
	expect(m.callsTo("swap_tokens").at(-1)).toMatchObject({ chain: "monad" });
});

describe("a conversation opened again", () => {
	const yesterday = new Date(Date.now() - 24 * 60 * 60_000).toISOString();

	it("reads everything again before any of it can be used", async () => {
		const m = await openApp({ asOf: yesterday }, { get_quote: never, get_balance: never });
		for (const tool of ["get_auth_status", "get_balance", "get_policy", "get_quote"]) {
			expect(m.callsTo(tool)).toHaveLength(1);
		}
		expect(m.text()).not.toContain("2450");
		expect(m.text()).not.toContain("10 ETH");
		expect(m.isArmed()).toBe(false);
	});

	it("draws what it finds, and does not speak to the model unasked", async () => {
		const m = await openApp(
			{ asOf: yesterday },
			{
				get_auth_status: auth({
					walletAddress: "0x9999000000000000000000000000000000001111",
				}),
				get_balance: { balances: { ETH: "3" } },
				get_quote: quote({ outputAmount: "3100" }),
			}
		);
		await m.after();
		expect(m.text()).toContain("0x9999…1111");
		expect(m.text()).toContain("3 ETH");
		expect(m.text()).toContain("3100");
		expect(m.intent()).toBe("simulate");
		expect(m.app.contexts).toEqual([]);
	});

	/** The card as it was, a minute later, over what was signed in between. */
	const again = (transactions: unknown, from: Partial<Snapshot> = {}, answers = {}) =>
		openApp(
			{ asOf: new Date(Date.now() - 60_000).toISOString(), ...from },
			{ get_activity: () => ({ transactions }), ...answers }
		);
	const ago = (ms: number) => ({ at: new Date(Date.now() - ms).toISOString() });

	// It said "Simulate", and then "Swap", for a swap that had gone through.
	it("shows the same swap that was sent while it was closed", async () => {
		const m = await again([signed(ago(30_000))]);
		await m.after(1000);
		expect(m.text()).toContain("confirmed");
		expect(m.text()).toContain("FibX has a swap of 1 ETH on record");
		expect(m.q("[data-action=explorer]").textContent).toBe("View on explorer");
		expect(m.callsTo("get_tx_status")).toEqual([{ hash: "0xfound0001", chain: "base" }]);
		expect(m.callsTo("get_quote")).toHaveLength(0);

		// A second one is a decision, and then a swap like any other.
		expect(m.intent()).toBe("swap-again");
		await m.press();
		expect(m.intent()).toBe("simulate");
	});

	it("holds the form while a wallet may still be asked for it", async () => {
		const line = ago(30_000);
		let transactions = [signed({ ...line, txHash: undefined })];
		const m = await openApp(
			{ asOf: new Date(Date.now() - 60_000).toISOString() },
			{ get_activity: () => ({ transactions }) }
		);
		expect(m.intent()).toBe("check");
		expect(m.text()).toContain("still be waiting for approval in your wallet");
		expect(m.app.contexts.at(-1)).toMatch(/unknown: 1 ETH on base.*do not call swap_tokens/is);
		expect(m.callsTo("get_quote")).toHaveLength(0);

		// It does not come off by going to another chain and back.
		m.choose(CHAIN, "monad");
		await m.after(1000);
		expect(m.intent()).toBe("simulate");
		m.choose(CHAIN, "base");
		await m.after(1000);
		expect(m.intent()).toBe("check");

		transactions = [signed(line)];
		await m.press();
		expect(m.text()).toContain("confirmed");
		expect(m.callsTo("swap_tokens")).toHaveLength(0);
	});

	// The wallet was connected on the card, after the snapshot was taken.
	it("keeps showing it once the wallet of today is known", async () => {
		const m = await again(
			[signed({ ...ago(30_000), txHash: undefined })],
			{
				auth: NO_WALLET,
				balances: null,
			},
			{ get_auth_status: auth() }
		);
		expect(m.q("[data-action=wallet]").textContent).toBe("0x0363…3d44");
		expect(m.intent()).toBe("check");
	});

	it("follows one that is only just out, and looks once for an old one", async () => {
		let status: "pending" | "confirmed" = "pending";
		const recent = await again(
			[signed(ago(30_000))],
			{},
			{ get_tx_status: () => txStatus(status) }
		);
		await recent.after(10_000);
		expect(recent.intent()).toBe("waiting");
		status = "confirmed";
		await recent.after(1000);
		expect(recent.text()).toContain("confirmed");
		recent.unmount();

		const old = await again(
			[signed(ago(60 * 60_000))],
			{ asOf: yesterday },
			{ get_tx_status: txStatus("not_found") }
		);
		await old.after(1000);
		expect(old.intent()).toBe("check");
		expect(old.callsTo("get_tx_status")).toHaveLength(1);
	});

	// Nothing on an empty card says that the amount about to be typed was sent.
	it("knows it also when the same amount is typed again", async () => {
		const m = await again([signed({ ...ago(30_000), amount: "0.50" })], {
			terms: null,
			quote: null,
		});
		m.type("input[data-field=amount]", "0.5");
		await m.after(1500);
		expect(m.text()).toContain("FibX has a swap of 0.5 ETH on record");
		expect(m.callsTo("get_quote")).toHaveLength(0);
	});

	it.each([
		["another chain", { chain: "monad" }],
		["another token", { token: "DAI" }],
		["another amount", { amount: "2" }],
		["a transfer", { action: "send" }],
		["one from before the card was first opened", ago(2 * 60_000)],
	])("does not take %s for it", async (_what, over) => {
		const m = await again([signed({ ...ago(30_000), ...over })]);
		expect(m.intent()).toBe("simulate");
		expect(m.text()).not.toContain("on record");
	});

	it("does not pass over a record it cannot read", async () => {
		const m = await again([], {}, { get_activity: fail("VALIDATION_ERROR", "Damaged.") });
		expect(m.text()).toContain("FibX could not check for an earlier swap");
		expect(m.callsTo("get_quote")).toHaveLength(0);
		await m.press();
		expect(m.intent()).toBe("simulate");
	});

	// 0.10.2 answered open_fibx without half of this, and on a chain that is gone.
	it("opens on what an earlier release answered", async () => {
		const snapshot = {
			asOf: undefined,
			chain: "citrea",
			auth: { authenticated: true, walletAddress: WALLET, sessionType: "walletconnect" },
			policy: { state: "active", rules: { maxValue: { base: "0.05" } }, path: "/p" },
			quoteError: "Failed to fetch tokens",
		} as unknown as Partial<Snapshot>;
		const m = await openApp(snapshot);
		await m.press("[data-action=toggle-policy]");
		expect(m.q<HTMLSelectElement>(CHAIN).value).toBe("base");
		expect(m.text()).toContain("none set");
		expect(m.intent()).toBe("simulate");
	});

	it("trusts a snapshot that was taken just now", async () => {
		const m = await openApp();
		expect(m.app.calls).toEqual([]);
	});
});

describe("answers that overlap", () => {
	it("ignores a late balance from the chain that was left", async () => {
		let answerHyper!: (body: unknown) => void;
		const m = await openApp(
			{},
			{
				get_balance: ({ chain }: Record<string, unknown>) =>
					chain === "hyperevm"
						? new Promise((resolve) => (answerHyper = resolve))
						: { balances: { ETH: "2" } },
			}
		);
		m.choose(CHAIN, "hyperevm");
		await m.after();
		m.choose(CHAIN, "base");
		await m.after();
		expect(m.text()).toContain("2 ETH");
		answerHyper({ balances: { ETH: "999" } });
		await m.after();
		expect(m.text()).not.toContain("999");
	});

	it("holds the chain, the session and the policy while a swap is under way", async () => {
		const m = await openApp({}, { get_tx_status: txStatus("pending") });
		await m.press("[data-action=toggle-policy]");
		await m.press();
		await m.press();
		const held = [
			CHAIN,
			"[data-action=wallet]",
			"select[aria-label=Rule]",
			"input[aria-label=Value]",
			"button[type=submit]",
		];
		for (const control of held) expect(m.q<HTMLButtonElement>(control).disabled).toBe(true);
	});

	it("lets go of them once the receipt is in", async () => {
		const m = await openApp();
		await m.press();
		await m.press();
		await m.after(1000);
		expect(m.intent()).toBe("swap-again");
		expect(m.q<HTMLSelectElement>(CHAIN).disabled).toBe(false);
		expect(m.callsTo("get_balance")).toHaveLength(1);
	});
});

// A host keeps only the last thing it was told.
describe("what the model is told", () => {
	it("still knows the outcome of a swap after the wallet was read again", async () => {
		const m = await openApp();
		await m.press();
		await m.press();
		expect(m.app.contexts.at(-1)).toMatch(/has not settled/);
		await m.after(1000);
		expect(m.app.contexts.at(-1)).toMatch(/Swap settled in block 7/);
		expect(m.app.contexts.at(-1)).toContain(`Wallet connected: ${WALLET} on base`);
	});

	it("keeps the last swap beside the next quote", async () => {
		const m = await openApp({}, { get_tx_status: txStatus("reverted") });
		await m.press();
		await m.press();
		await m.after(1000);
		await m.press();
		const told = m.app.contexts.at(-1);
		expect(told).toMatch(/REVERTED/);
		expect(told).toMatch(/A quote, not a swap/);
	});
});

describe("by keyboard and by ear", () => {
	const focused = () => document.activeElement as HTMLElement;
	const escape = () =>
		focused().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

	it("moves into the token list and back to the button that opened it", async () => {
		const m = await openApp();
		m.q("[data-action=pick-to]").focus();
		await m.press("[data-action=pick-to]");
		expect(focused().getAttribute("type")).toBe("search");
		escape();
		await m.after();
		expect(m.container.querySelector("[role=dialog]")).toBeNull();
		expect(focused().dataset.action).toBe("pick-to");

		await m.press("[data-action=pick-from]");
		await m.press('[data-token="DAI"]');
		expect(focused().dataset.action).toBe("pick-from");
	});

	it("moves through pairing and back", async () => {
		const { phone, from, answers } = signedOut();
		const m = await openApp(from, answers);
		await m.press("[data-action=wallet]");
		expect(focused().dataset.action).toBe("connect");
		await m.press("[data-action=connect]");
		expect(focused().dataset.action).toBe("open-wallet");
		phone.approved = true;
		await m.after(1000);
		expect(focused().dataset.action).toBe("wallet");
	});

	it("asks about the session with the focus on the harmless answer", async () => {
		const m = await openApp();
		await m.press("[data-action=wallet]");
		expect(focused().dataset.action).toBe("keep-session");
		await m.press("[data-action=keep-session]");
		expect(focused().dataset.action).toBe("wallet");
	});

	it("keeps the focus on the primary button while it waits", async () => {
		const m = await openApp({}, { swap_tokens: never });
		m.primary().focus();
		await m.press();
		expect(m.intent()).toBe("simulating");
		expect(m.primary().disabled).toBe(false);
		expect(m.primary().getAttribute("aria-disabled")).toBe("true");
		expect(focused()).toBe(m.primary());
		await m.press();
		expect(m.callsTo("swap_tokens")).toHaveLength(1);
	});

	it("says each step in one polite live region", async () => {
		const m = await openApp();
		expect(m.container.querySelectorAll("[role=status], [aria-live]")).toHaveLength(1);
		const said = () => m.q("[role=status]").textContent;
		await m.press();
		expect(said()).toContain("simulation passed");
		await m.press();
		expect(said()).toContain("Waiting for it to confirm");
		await m.after(1000);
		expect(said()).toContain("confirmed");
		m.type("input[data-field=amount]", "2");
		await m.after(500);
		expect(said()).toContain("2 ETH for about 4900 USDC");
	});

	it("names every control", async () => {
		const { from, answers } = signedOut();
		const m = await openApp(from, answers);
		const unnamed = () =>
			[...m.container.querySelectorAll("button, input, select, textarea")].filter(
				(el) => !el.getAttribute("aria-label") && !el.textContent?.trim()
			);
		await m.press("[data-action=toggle-policy]");
		expect(unnamed()).toEqual([]);
		await m.press("[data-action=pick-to]");
		expect(unnamed()).toEqual([]);
		await m.press("button[aria-label=Close]");
		await m.press("[data-action=wallet]");
		await m.press("[data-action=connect]");
		expect(unnamed()).toEqual([]);
	});
});
