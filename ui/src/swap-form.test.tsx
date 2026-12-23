// @vitest-environment happy-dom
import { App } from "@modelcontextprotocol/ext-apps";
import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FibxApp } from "./app.js";
import {
	auth,
	broadcast,
	earlier,
	fail,
	mount,
	NO_WALLET,
	openApp,
	quote,
	quoteAsked,
	ROUTER,
	signed,
	simulation,
	snapshot,
	txStatus,
} from "./test-utils.js";

afterEach(() => {
	vi.useRealTimers();
	document.body.innerHTML = "";
});

const timedOut = () => {
	throw new Error("MCP error -32001: Request timed out");
};
/** Simulates fine, then does this when asked to send. */
const whenSent = (answer: unknown) => ({
	swap_tokens: ({ simulate }: Record<string, unknown>) =>
		simulate ? simulation() : typeof answer === "function" ? answer() : answer,
});
const never = () => new Promise(() => {});

describe("what is drawn", () => {
	it("shows the quote: amounts, rate, floor and route", async () => {
		const m = await openApp();
		for (const part of ["2450", "1 ETH ≈ 2450 USDC", "Min 2437.75 USDC", "via Hydrex"]) {
			expect(m.text()).toContain(part);
		}
	});

	it("shows the network fee once a simulation has found it", async () => {
		const m = await openApp({}, { swap_tokens: simulation({ estimatedFee: "0.000004 ETH" }) });
		await m.press();
		expect(m.text()).toContain("0.000004 ETH");
	});

	it("refuses a snapshot whose quote is for other terms", async () => {
		const m = await openApp({ quote: quote({ inputAmount: "0.1" }) });
		expect(m.intent()).toBe("retry");
		await m.press();
		expect(m.callsTo("swap_tokens")).toHaveLength(0);
	});
});

describe("the two steps", () => {
	it("offers Swap only after a simulation that passed", async () => {
		const m = await openApp();
		expect(m.intent()).toBe("simulate");
		await m.press();
		expect(m.intent()).toBe("swap");
		expect(m.swaps()).toHaveLength(0);
		await m.press();
		expect(m.swaps()).toHaveLength(1);
	});

	it("starts over when the terms change after a simulation", async () => {
		const m = await openApp();
		await m.press();
		m.type("input[data-field=amount]", "2");
		await m.after();
		expect(m.isArmed()).toBe(false);
		await m.after(400);
		expect(m.callsTo("get_quote")).toEqual([expect.objectContaining({ amount: "2" })]);
		expect(m.intent()).toBe("simulate");
	});

	it("sends one swap for two presses in the same tick", async () => {
		const m = await openApp({}, whenSent(never));
		await m.press();
		m.primary().click();
		m.primary().click();
		await m.after();
		expect(m.swaps()).toHaveLength(1);
	});

	// A simulation can answer within a double click, which would then swap.
	it("does not take the second half of a double click on Simulate as Swap", async () => {
		const m = await openApp();
		await m.press();
		m.primary().dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
		await m.after();
		expect(m.swaps()).toHaveLength(0);
	});

	// The repeats come without a click count, so the guard above does not see them.
	it.each([
		["Simulate", 0.2],
		["Accept", 17.21],
	])("does not get from %s to a sent swap on one held Enter", async (label, priceImpact) => {
		const m = await openApp(
			{ quote: quote({ priceImpact }) },
			{ swap_tokens: simulation({ priceImpact }) }
		);
		m.primary().focus();
		expect(m.primary().textContent).toContain(label);
		await m.holdEnter(3000);
		expect(m.swaps()).toHaveLength(0);
		// One press, one step.
		expect(m.callsTo("swap_tokens")).toHaveLength(label === "Simulate" ? 1 : 0);
		await m.holdEnter(33);
		expect(m.callsTo("swap_tokens")).toHaveLength(label === "Simulate" ? 2 : 1);
	});

	it("lets the other keys repeat, or a held Tab would end at a button", async () => {
		const m = await openApp();
		const tab = new KeyboardEvent("keydown", {
			key: "Tab",
			repeat: true,
			bubbles: true,
			cancelable: true,
		});
		expect(m.primary().dispatchEvent(tab)).toBe(true);
	});

	it("never sends anything by itself", async () => {
		const m = await openApp();
		m.type("input[data-field=amount]", "3");
		await m.after(10 * 60_000);
		expect(m.callsTo("swap_tokens")).toHaveLength(0);
	});
});

describe("a swap nobody can account for", () => {
	/** Every control that can be pressed, pressed, over and over. */
	async function pressEverything(m: Awaited<ReturnType<typeof openApp>>) {
		for (let round = 0; round < 3; round += 1) {
			for (const button of m.container.querySelectorAll<HTMLButtonElement>(".card button")) {
				if (button.isConnected && !button.disabled) button.click();
				await m.after(500);
			}
		}
	}

	// Real SDK, real protocol. Its default timeout is a minute, and a card that
	// took that for a failure offered the swap again while the first was still
	// waiting on a phone: approving both sent two.
	it("waits for an approval slower than the SDK's own timeout, and sends one swap", async () => {
		vi.useFakeTimers();
		const [ours, hosts] = InMemoryTransport.createLinkedPair();
		const app = new App({ name: "FibX", version: "1.0.0" }, {}, { autoResize: false });
		const bridge = new AppBridge(
			null,
			{ name: "host", version: "0" },
			{ serverTools: {}, updateModelContext: {} }
		);
		const sent: string[] = [];
		bridge.oncalltool = async ({ name, arguments: args = {} }) => {
			const say = (body: unknown) => ({
				content: [{ type: "text" as const, text: JSON.stringify(body) }],
			});
			if (name === "get_tx_status") return say(txStatus("confirmed"));
			if (name === "get_auth_status") return say(auth());
			if (name === "get_balance") return say({ balances: { ETH: "9" } });
			if (args.simulate) return say(simulation());
			await new Promise((approved) => setTimeout(approved, 75_000));
			sent.push(`0xhash000000${sent.length}`);
			return say(broadcast({ txHash: sent.at(-1) }));
		};
		bridge.onupdatemodelcontext = async () => ({});
		await bridge.connect(hosts);
		const connected = app.connect(ours);
		await vi.advanceTimersByTimeAsync(10);
		await connected;

		const m = mount(<FibxApp app={app} snapshot={snapshot()} />);
		const primary = () => m.q<HTMLButtonElement>("button[data-action=primary]");
		for (let second = 0; second < 180; second += 1) {
			// Someone impatient, pressing whatever the button offers.
			if (primary().dataset.intent !== "swap-again") primary().click();
			await vi.advanceTimersByTimeAsync(1000);
		}
		expect(sent).toEqual(["0xhash0000000"]);
		expect(m.text()).toContain("confirmed");
	});

	// A phone approval can still come after the host stopped listening.
	it("locks the swap when the call is lost, and says where to look", async () => {
		const m = await openApp({}, whenSent(timedOut));
		await m.press();
		await m.press();
		expect(m.text()).toContain("Unresolved".toLowerCase());
		expect(m.text()).toContain("Check your wallet's activity");
		expect(m.app.contexts.at(-1)).toMatch(/unknown.*do not call swap_tokens/is);
		await pressEverything(m);
		expect(m.swaps()).toHaveLength(1);
		for (const field of ["amount", "slippage"]) {
			expect(m.q<HTMLInputElement>(`input[data-field=${field}]`).disabled).toBe(true);
		}
	});

	it("speaks of a request in the wallet only where there is one", async () => {
		for (const [sessionType, asks] of [
			["walletconnect", true],
			["private-key", false],
		] as const) {
			const m = await openApp({ auth: auth({ sessionType }) }, whenSent(timedOut));
			await m.press();
			await m.press();
			expect(m.text().includes("waiting for approval in your wallet")).toBe(asks);
			m.unmount();
		}
	});

	it.each([
		["TX_UNCONFIRMED", undefined],
		["TX_UNCONFIRMED", { txHash: "0xmaybe0001" }],
		["UNKNOWN_ERROR", undefined],
	])("does not offer the swap again after %s %o", async (code, details) => {
		const m = await openApp(
			{},
			{
				...whenSent(fail(code, "It went wrong.", details)),
				get_tx_status: txStatus("not_found", "0xmaybe0001"),
			}
		);
		await m.press();
		await m.press();
		await pressEverything(m);
		expect(m.swaps()).toHaveLength(1);
		expect(m.text()).toContain("unresolved");
	});

	it("offers another try when the server says that nothing was sent", async () => {
		const m = await openApp({}, whenSent(fail("WALLET_REJECTED", "Rejected in the wallet.")));
		await m.press();
		await m.press();
		expect(m.text()).toContain("Rejected in your wallet");
		expect(m.text()).toContain("The swap was not sent.");
		expect(m.intent()).toBe("retry");
		expect(m.app.contexts.at(-1)).toContain("was not sent");
		await m.press();
		expect(m.intent()).toBe("swap");
	});

	it("settles from Check again, which only reads", async () => {
		let status: "pending" | "confirmed" = "pending";
		const m = await openApp(
			{},
			{
				...whenSent(fail("TX_UNCONFIRMED", "Not heard back.", { txHash: "0xmaybe0001" })),
				get_tx_status: () => txStatus(status, "0xmaybe0001"),
			}
		);
		await m.press();
		await m.press();
		expect(m.intent()).toBe("check");
		expect(m.text()).toContain("still pending");
		status = "confirmed";
		await m.press();
		expect(m.text()).toContain("confirmed");
		expect(m.intent()).toBe("swap-again");
		expect(m.swaps()).toHaveLength(1);
	});

	// The phone was slow, the host gave up, and the approval came after that.
	it("finds the swap in the server's record once it was signed", async () => {
		const transactions: unknown[] = [];
		const m = await openApp(
			{},
			{ ...whenSent(timedOut), get_activity: () => ({ transactions }) }
		);
		await m.press();
		await m.press();
		expect(m.intent()).toBe("check");
		transactions.unshift(signed());
		await m.press();
		expect(m.callsTo("get_tx_status")).toEqual([{ hash: "0xfound0001", chain: "base" }]);
		expect(m.text()).toContain("confirmed");
		expect(m.container.querySelector("[data-action=explorer]")).not.toBeNull();
		expect(m.app.contexts.at(-1)).toContain("0xfound0001");
		expect(m.swaps()).toHaveLength(1);
	});

	it.each([
		["another action", [{ action: "send" }]],
		["another amount", [{ amount: "2" }]],
		["another token", [{ token: "DAI" }]],
		["one from before the press", [{ at: "2020-01-01T00:00:00.000Z" }]],
		["one that has no hash yet", [{ txHash: undefined }]],
		["two that could both be it", [{}, { txHash: "0xfound0002" }]],
	])("does not take %s in the record for it", async (_what, entries) => {
		const m = await openApp(
			{},
			{
				...whenSent(timedOut),
				get_activity: () => ({ transactions: entries.map((entry) => signed(entry)) }),
			}
		);
		await m.press();
		await m.press();
		expect(m.callsTo("get_tx_status")).toHaveLength(0);
		expect(m.intent()).toBe("check");
	});

	// With no hash there is nothing to look up. The balance is what is left.
	it("compares the balance when there is no hash to look up", async () => {
		const m = await openApp(
			{},
			{ ...whenSent(timedOut), get_balance: { balances: { ETH: "9" } } }
		);
		await m.press();
		await m.press();
		expect(m.text()).toContain("you hold 9 ETH, and held 10 before the swap");
		expect(m.intent()).toBe("check");
	});

	/** Asks for the approval first, and loses track of a transaction to this address. */
	const lostAt = (to: string, status: () => "pending" | "confirmed" | "reverted") => ({
		swap_tokens: ({ simulate }: Record<string, unknown>) =>
			simulate
				? simulation({ requiresApproval: true })
				: fail("TX_UNCONFIRMED", "Not heard back.", { txHash: "0xmaybe0001" }),
		get_tx_status: () => txStatus(status(), "0xmaybe0001", to),
	});

	// The server never gets past the transaction it reports. When that is the
	// approval, the swap itself was not sent, and can be tried again.
	it.each(["confirmed", "reverted"] as const)(
		"lets go once the transaction turns out to be an approval that %s",
		async (outcome) => {
			let status: "pending" | typeof outcome = "pending";
			const m = await openApp(
				{},
				lostAt("0xtoken", () => status)
			);
			await m.press();
			await m.press();
			expect(m.text()).toContain("only the approval before the swap was sent");
			expect(m.intent()).toBe("check");
			status = outcome;
			await m.press();
			expect(m.text()).toMatch(/the swap was not sent/i);
			expect(m.text().includes("the router may spend 1 ETH")).toBe(outcome === "confirmed");
			expect(m.app.contexts.at(-1)).toContain("was not sent");
			await m.press();
			expect(m.intent()).toBe("swap");
		}
	);

	it("takes a transaction to the router for the swap, approval or not", async () => {
		const m = await openApp(
			{},
			lostAt(ROUTER.toUpperCase().replace("0X", "0x"), () => "confirmed")
		);
		await m.press();
		await m.press();
		expect(m.text()).toContain("confirmed");
		expect(m.intent()).toBe("swap-again");
	});

	it.each([
		["TX_REVERTED", "The approval failed"],
		["TX_REPLACED", "The approval was replaced in your wallet"],
	])("offers another try after %s, which is about the approval", async (code, said) => {
		const m = await openApp(
			{},
			{
				swap_tokens: ({ simulate }: Record<string, unknown>) =>
					simulate
						? simulation({ requiresApproval: true })
						: fail(code, "Approval transaction 0xa…", { txHash: "0xa" }),
			}
		);
		await m.press();
		await m.press();
		expect(m.text()).toContain(said);
		expect(m.intent()).toBe("retry");
		// It says what became of the approval, so nothing is left to wonder about.
		expect(m.text()).not.toContain("may already have been sent");
	});

	// The model, or the card beside this one. The server sends the same swap once at
	// a time, and turns this one away for as long as the wallet is being asked.
	describe("and another call was already asking for it", () => {
		const underWay = fail("TX_UNCONFIRMED", "Another call is sending exactly this right now.");
		const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
		const before = { at: minutesAgo(9), txHash: "0xbefore0001" };

		it("waits for that one, and tells it from others like it", async () => {
			const asked = { at: minutesAgo(2), txHash: undefined };
			let transactions = [signed(asked), signed(before)];
			const m = await openApp(
				{},
				{ ...whenSent(underWay), get_activity: () => ({ transactions }) }
			);
			await m.press();
			await m.press();
			expect(m.intent()).toBe("check");
			await pressEverything(m);
			expect(m.swaps()).toHaveLength(1);
			expect(m.callsTo("get_tx_status")).toHaveLength(0);

			const after = { at: minutesAgo(0), txHash: "0xafter0001" };
			transactions = [
				signed(after),
				signed({ ...asked, txHash: "0xfound0001" }),
				signed(before),
			];
			await m.press();
			expect(m.callsTo("get_tx_status")).toEqual([{ hash: "0xfound0001", chain: "base" }]);
			expect(m.text()).toContain("confirmed");
			expect(m.intent()).toBe("swap-again");
		});

		// It has not written anything yet: an approval or a price comes first.
		it("does not report the last swap like it in its place", async () => {
			const m = await openApp(
				{},
				{ ...whenSent(underWay), get_activity: () => ({ transactions: [signed(before)] }) }
			);
			await m.press();
			await m.press();
			await m.press();
			expect(m.intent()).toBe("check");
			expect(m.text()).not.toContain("confirmed");
		});
	});

	/**
	 * The server cannot know that this card heard a slow answer, so it hands the
	 * first swap over instead of sending the second. The card has shown its end.
	 */
	it("sends the same swap again when that is what the user asks for", async () => {
		let sent = 0;
		let held: unknown;
		const m = await openApp(
			{},
			{
				swap_tokens: ({ simulate }: Record<string, unknown>) => {
					if (held) {
						const answer = held;
						held = undefined;
						return answer;
					}
					if (simulate) return simulation();
					sent += 1;
					const txHash = `0xhash000000${sent}`;
					held = earlier(broadcast({ txHash }));
					return broadcast({ txHash });
				},
			}
		);
		for (let i = 1; i <= 2; i++) {
			await m.press(); // simulates
			await m.press(); // swaps
			await m.after(1000);
			expect(m.intent()).toBe("swap-again");
			expect(sent).toBe(i);
			expect(m.text()).not.toContain("An earlier call");
			await m.press(); // a new quote
		}
	});

	// A conversation that lost track of a swap, and the next card in it.
	describe("and an earlier call had sent it", () => {
		it("shows that one in place of a simulation, and sends nothing", async () => {
			const m = await openApp({}, { swap_tokens: earlier(broadcast()) });
			await m.press();
			expect(m.text()).toContain("An earlier call had already asked for exactly this swap");
			expect(m.q("[role=status]").textContent).toContain("Nothing was sent now");
			await m.after(1000);
			expect(m.text()).toContain("confirmed");
			expect(m.swaps()).toHaveLength(0);
		});

		it("says so too when it is Swap that finds it", async () => {
			const m = await openApp({}, whenSent(earlier(broadcast())));
			await m.press();
			await m.press();
			expect(m.text()).toContain("An earlier call had already asked for exactly this swap");
		});

		it.each([
			["with a hash", { txHash: "0xmaybe0001" }],
			["with none", undefined],
		])(
			"locks the form when nobody knows what became of that one, %s",
			async (_what, details) => {
				const unconfirmed = fail("TX_UNCONFIRMED", "Not heard back.", details);
				const m = await openApp(
					{},
					{
						swap_tokens: earlier(unconfirmed),
						get_tx_status: txStatus("not_found", "0xmaybe0001"),
					}
				);
				await m.press();
				expect(m.text()).toContain("unresolved");
				expect(m.text()).toContain(
					"An earlier call had already asked for exactly this swap"
				);
				await pressEverything(m);
				expect(m.callsTo("swap_tokens")).toHaveLength(1);
			}
		);
	});

	it("keeps looking for the receipt when a look fails", async () => {
		let looks = 0;
		const m = await openApp(
			{},
			{
				get_tx_status: () => {
					looks += 1;
					return looks < 4 ? fail("RPC_ERROR", "Rate limited.") : txStatus("confirmed");
				},
			}
		);
		await m.press();
		await m.press();
		await m.after(3000);
		expect(m.intent()).toBe("waiting");
		await m.after(1000);
		expect(m.text()).toContain("confirmed");
	});

	it("gives up on a receipt after two minutes, and can still be asked", async () => {
		let status: "pending" | "confirmed" = "pending";
		const m = await openApp({}, { get_tx_status: () => txStatus(status) });
		await m.press();
		await m.press();
		await m.after(125_000);
		expect(m.text()).toContain("unresolved");
		// The quote it was sent on is still what explains the numbers.
		expect(m.text()).toContain("via Hydrex");
		status = "confirmed";
		await m.press();
		expect(m.text()).toContain("confirmed");
	});

	// When no endpoint answers, one look takes the server most of a minute. A hundred
	// and twenty of them held the card for an hour and a half.
	it("gives up in minutes also when every look is slow", async () => {
		const slow = () =>
			new Promise((answer) =>
				setTimeout(
					() => answer(fail("RPC_ERROR", "The chain's RPC did not answer.")),
					48_400
				)
			);
		const m = await openApp({}, { get_tx_status: slow });
		await m.press();
		await m.press();
		expect(m.intent()).toBe("waiting");
		await m.after(3 * 60_000);
		expect(m.intent()).toBe("check");
		expect(m.q<HTMLButtonElement>("[data-action=wallet]").disabled).toBe(false);
		expect(m.text()).toContain("could not be checked just now");
	});

	// Sped up in the wallet, it lands under another hash, and this one is never found.
	it("says where to look for a transaction the network does not have", async () => {
		const m = await openApp({}, { get_tx_status: txStatus("not_found") });
		await m.press();
		await m.press();
		await m.after(125_000);
		expect(m.text()).toContain("sped up or cancelled in a wallet gets a new hash");
		expect(m.text()).not.toContain("never have arrived");
	});

	it("holds the form for its own chain and leaves the rest of the card free", async () => {
		const m = await openApp({}, whenSent(timedOut));
		await m.press();
		expect(m.q<HTMLSelectElement>("select[aria-label=Chain]").disabled).toBe(false);
		await m.press();
		expect(m.q<HTMLSelectElement>("select[aria-label=Chain]").disabled).toBe(false);
		expect(m.q<HTMLButtonElement>("button[data-action=wallet]").disabled).toBe(false);

		m.choose("select[aria-label=Chain]", "monad");
		await m.after(1000);
		expect(m.intent()).toBe("simulate");
		expect(m.text()).toContain("MON");

		m.choose("select[aria-label=Chain]", "base");
		await m.after(1000);
		expect(m.intent()).toBe("check");
		expect(m.swaps()).toHaveLength(1);
	});

	// The field said 0.1, and the swap that followed was signed with 3.
	it("shows the slippage it goes by when it comes back to that chain", async () => {
		const transactions: unknown[] = [];
		const m = await openApp(
			{
				terms: { from: "ETH", to: "USDC", amount: "1", slippage: 3 },
				quote: quote({ slippage: 3 }),
			},
			{ ...whenSent(timedOut), get_activity: () => ({ transactions }) }
		);
		await m.press();
		await m.press();
		m.choose("select[aria-label=Chain]", "monad");
		await m.after(500);
		m.type("input[data-field=slippage]", "0.1");
		await m.after(500);
		m.choose("select[aria-label=Chain]", "base");
		await m.after(500);
		transactions.push(signed());
		await m.press();
		expect(m.intent()).toBe("swap-again");
		await m.press();
		await m.press();
		await m.press();
		expect(m.swaps()).toHaveLength(2);
		expect(m.field("slippage")).toBe(String(m.swaps().at(-1)!.slippage));
	});

	it("keeps holding it through a sign-out and back in with the same wallet", async () => {
		let session = auth();
		const m = await openApp(
			{},
			{
				...whenSent(timedOut),
				get_auth_status: () => session,
				app_logout: () => {
					session = NO_WALLET;
					return { ok: true };
				},
				app_connect_wallet: { uri: "wc:x", qrDataUri: "data:,", pairingId: "p" },
				get_connect_status: () => {
					session = auth();
					return { status: "connected" };
				},
			}
		);
		await m.press();
		await m.press();
		await m.press("[data-action=wallet]");
		await m.press("[data-action=end-session]");
		expect(m.intent()).toBe("connect");
		await m.press();
		await m.press("[data-action=connect]");
		await m.after(1000);
		expect(m.intent()).toBe("check");
	});
});

describe("the price a swap is sent at", () => {
	// The server prices the swap again when it runs. Without the floor, a card
	// showing 2450 signed whatever that second price was.
	it("sends the floor on screen with the simulation and with the swap", async () => {
		const m = await openApp();
		await m.press();
		await m.press();
		expect(m.callsTo("swap_tokens")).toEqual([
			expect.objectContaining({ simulate: true, min_received: "2437.75" }),
			expect.objectContaining({ min_received: "2437.75" }),
		]);
	});

	it("gets a new price before an old one can be simulated", async () => {
		const m = await openApp({}, { get_quote: never });
		await m.after(29_000);
		expect(m.isArmed()).toBe(true);
		await m.after(2_000);
		expect(m.callsTo("get_quote")).toHaveLength(1);
		expect(m.isArmed()).toBe(false);
		// The old numbers stay until the new ones come, so the card does not flicker.
		expect(m.text()).toContain("2450");
	});

	it("does not swap on an old price that was simulated in time", async () => {
		const m = await openApp({}, { get_quote: () => quote({ outputAmount: "1200" }) });
		await m.press();
		expect(m.intent()).toBe("swap");
		await m.after(31_000);
		expect(m.intent()).toBe("simulate");
		expect(m.text()).toContain("1200");
		await m.press();
		expect(m.callsTo("swap_tokens").at(-1)).toMatchObject({ min_received: "1194" });
	});

	// A laptop that slept: the clock moved, and no timer ran.
	it("checks the age again at the press", async () => {
		const m = await openApp();
		await m.press();
		vi.setSystemTime(Date.now() + 10 * 60_000);
		await m.press();
		expect(m.swaps()).toHaveLength(0);
		expect(m.callsTo("get_quote")).toHaveLength(1);
	});

	it("stops refreshing a card nobody is using, and asks before going on", async () => {
		const m = await openApp();
		await m.after(60 * 60_000);
		expect(m.callsTo("get_quote").length).toBeLessThan(15);
		expect(m.intent()).toBe("refresh");
		const before = m.callsTo("get_quote").length;
		await m.press();
		expect(m.callsTo("get_quote")).toHaveLength(before + 1);
		expect(m.intent()).toBe("simulate");
	});

	it.each(["PRICE_MOVED", "PRICE_IMPACT", "ROUTE_REJECTED"])(
		"answers %s with a new price, not with the same swap again",
		async (code) => {
			const m = await openApp({}, { swap_tokens: fail(code, "Below what was agreed to.") });
			await m.press();
			expect(m.primary().textContent).toBe("Get a new quote");
			await m.press();
			expect(m.callsTo("get_quote")).toHaveLength(1);
			expect(m.callsTo("swap_tokens")).toHaveLength(1);
		}
	);
});

describe("a high price impact", () => {
	const HIGH = { quote: quote({ priceImpact: 17.21, usdOut: 2028 }) };
	const sim = { swap_tokens: simulation({ priceImpact: 17.21 }) };

	it("takes a click that names it, and only then tells the server to allow it", async () => {
		const m = await openApp(HIGH, sim);
		expect(m.text()).toContain("Price impact 17.21%");
		expect(m.intent()).toBe("accept-impact");
		expect(m.primary().textContent).toContain("17.21%");
		await m.press();
		expect(m.callsTo("swap_tokens")).toHaveLength(0);

		expect(m.intent()).toBe("simulate");
		await m.press();
		expect(m.primary().textContent).toBe("Swap anyway — 17.21% price impact");
		await m.press();
		expect(m.callsTo("swap_tokens")).toEqual([
			expect.objectContaining({ simulate: true, max_price_impact: 18 }),
			expect.objectContaining({ max_price_impact: 18 }),
		]);
	});

	it("treats an unknown impact the same way", async () => {
		const m = await openApp(
			{ quote: quote({ priceImpact: null, usdOut: null }) },
			{ swap_tokens: simulation({ priceImpact: null }) }
		);
		expect(m.text()).toContain("Price impact unknown");
		expect(m.primary().textContent).toBe("Accept an unknown price impact");
		await m.press();
		await m.press();
		await m.press();
		expect(m.swaps()).toEqual([expect.objectContaining({ max_price_impact: 100 })]);
	});

	it("asks again when the simulation finds more than was accepted", async () => {
		const m = await openApp({}, { swap_tokens: simulation({ priceImpact: 9 }) });
		await m.press();
		expect(m.primary().textContent).toBe("Accept 9.00% price impact");
		await m.press();
		expect(m.swaps()).toHaveLength(0);
		await m.press();
		expect(m.swaps()).toEqual([expect.objectContaining({ max_price_impact: 9 })]);
	});

	it("forgets the acceptance when the terms change", async () => {
		const m = await openApp(HIGH, {
			...sim,
			get_quote: (args: Record<string, unknown>) =>
				quote({ inputAmount: String(args.amount), priceImpact: 17.21 }),
		});
		await m.press();
		expect(m.intent()).toBe("simulate");
		m.type("input[data-field=amount]", "2");
		await m.after(500);
		expect(m.intent()).toBe("accept-impact");
	});

	it("says nothing of it to the server when it is small", async () => {
		const m = await openApp();
		await m.press();
		expect(m.callsTo("swap_tokens")[0]).not.toHaveProperty("max_price_impact");
	});
});

describe("what the fields accept", () => {
	it("refuses a slippage it was opened with that it would refuse if typed", async () => {
		const m = await openApp({
			terms: { from: "ETH", to: "USDC", amount: "1", slippage: 50 },
			quote: quote({ slippage: 50 }),
		});
		expect(m.isArmed()).toBe(false);
		expect(m.text()).toContain("above 5%");
		await m.press();
		expect(m.callsTo("swap_tokens")).toHaveLength(0);
	});

	it.each(["0,1", "50", "", "abc"])(
		"takes Swap away while the slippage field says %o",
		async (text) => {
			const m = await openApp();
			await m.press();
			expect(m.isArmed()).toBe(true);
			m.type("input[data-field=slippage]", text);
			await m.after();
			expect(m.isArmed()).toBe(false);
			expect(m.q("#slippage-problem").getAttribute("role")).toBe("alert");
		}
	);

	it("leaves the slippage text as it is being typed", async () => {
		const m = await openApp();
		for (const text of ["1.5", "1.", "1.2"]) {
			m.type("input[data-field=slippage]", text);
			await m.after();
			expect(m.field("slippage")).toBe(text);
		}
		await m.after(400);
		expect(m.callsTo("get_quote").at(-1)).toMatchObject({ slippage: 1.2 });
	});

	// Half the world writes one and a half that way, and it used to be read as 15.
	it("refuses a decimal comma itself, without asking the server", async () => {
		const m = await openApp();
		m.type("input[data-field=amount]", "1,5");
		await m.after(1000);
		expect(m.text()).toContain("write 1.5, not 1,5");
		expect(m.isArmed()).toBe(false);
		expect(m.callsTo("get_quote")).toHaveLength(0);
	});

	it("does not quote an empty or zero amount, and does not call it a mistake", async () => {
		const m = await openApp();
		for (const text of ["", "0", "."]) {
			m.type("input[data-field=amount]", text);
			await m.after(1000);
			expect(m.intent()).toBe("enter-amount");
		}
		expect(m.callsTo("get_quote")).toHaveLength(0);
		expect(m.container.querySelector("[role=alert]")).toBeNull();
	});

	it("blocks an amount over the balance, and names the shortfall", async () => {
		const m = await openApp({ balances: { ETH: "0.5" } });
		expect(m.primary().textContent).toBe("Insufficient ETH balance");
		expect(m.isArmed()).toBe(false);
	});

	// get_balance leaves out a token there is none of.
	it("reads a token missing from the balances as none held", async () => {
		const m = await openApp({
			terms: { from: "DAI", to: "ETH", amount: "5", slippage: 0.5 },
			quote: quote({ fromToken: "DAI", toToken: "ETH", inputAmount: "5" }),
		});
		expect(m.primary().textContent).toBe("Insufficient DAI balance");
		expect(m.text()).toContain("0 DAI");
	});

	// All of it leaves nothing for the fee, which shows only once it is sent.
	it("keeps the network fee back when the whole native balance is used", async () => {
		const m = await openApp({ balances: { ETH: "0.012345678901234567" } });
		await m.press("button[data-action=max]");
		expect(m.field("amount")).toBe("0.012245678901234567");
		await m.after(400);
		expect(m.isArmed()).toBe(true);
	});

	it("uses all of a token, and each chain's own reserve", async () => {
		const m = await openApp({}, { get_balance: { balances: { MON: "7.5", USDC: "3" } } });
		m.choose("select[aria-label=Chain]", "monad");
		await m.after(500);
		await m.press("button[data-action=max]");
		expect(m.field("amount")).toBe("6.5");
		await m.press("button[data-action=flip]");
		await m.press("button[data-action=max]");
		expect(m.field("amount")).toBe("3");
	});

	// What the server could not look up when it opened, it can a moment later.
	it.each([
		["in lower case", "eth"],
		["by address", "0x0000000000000000000000000000000000000000"],
	])("trades a token first named %s", async (_how, from) => {
		const m = await openApp(
			{
				terms: { from, to: "USDC", amount: "1", slippage: 0.5 },
				quote: null,
				quoteError: { code: "FIBROUS_ERROR", message: "Failed to fetch tokens" },
			},
			{ get_quote: quote() }
		);
		await m.press();
		expect(m.text()).toContain("ETH");
		expect(m.intent()).toBe("simulate");
		expect(m.isArmed()).toBe(true);
	});
});

describe("requests that overlap", () => {
	/** get_quote, answered by hand. */
	function slowQuotes() {
		const waiting: { args: Record<string, unknown>; answer: (body: unknown) => void }[] = [];
		return {
			waiting,
			get_quote: (args: Record<string, unknown>) =>
				new Promise((answer) => waiting.push({ args, answer })),
		};
	}

	it("keeps the newest quote when an older one answers last, or fails last", async () => {
		const { waiting, get_quote } = slowQuotes();
		const m = await openApp({}, { get_quote });
		for (const amount of ["2", "3", "4"]) {
			m.type("input[data-field=amount]", amount);
			await m.after(400);
		}
		waiting[2]!.answer(quoteAsked(waiting[2]!.args));
		await m.after();
		waiting[0]!.answer(quoteAsked(waiting[0]!.args));
		waiting[1]!.answer(fail("RPC_ERROR", "Too late."));
		await m.after();
		expect(m.text()).toContain("9800");
		expect(m.intent()).toBe("simulate");
	});

	it("does not show one chain's quote under another", async () => {
		const { waiting, get_quote } = slowQuotes();
		const m = await openApp({ terms: null, quote: null }, { get_quote });
		m.type("input[data-field=amount]", "1");
		await m.after(400);
		m.choose("select[aria-label=Chain]", "monad");
		await m.after(100);
		waiting[0]!.answer(quoteAsked(waiting[0]!.args));
		await m.after();
		expect(m.text()).not.toContain("2450");
		expect(waiting[1]!.args).toMatchObject({ chain: "monad", from_token: "MON", amount: "1" });
	});

	it.each([
		["chain", { chain: "monad" }],
		["pair", { toToken: "DAI" }],
		["amount", { inputAmount: "3" }],
		["slippage", { slippage: 5 }],
	])("refuses an answer for another %s", async (_what, wrong) => {
		const m = await openApp({}, { get_quote: quote({ inputAmount: "2", ...wrong }) });
		m.type("input[data-field=amount]", "2");
		await m.after(500);
		expect(m.text()).toContain("FibX refused this quote");
		expect(m.callsTo("swap_tokens")).toHaveLength(0);
	});
});

describe("what it says", () => {
	it("tells a refused route apart from a price that moved", async () => {
		const reason =
			"The route API's response was refused: its minimum received, 1, is below the quoted 2450 less 0.5% slippage. Nothing was signed.";
		const m = await openApp({}, { swap_tokens: fail("ROUTE_REJECTED", reason) });
		await m.press();
		expect(m.text()).toContain("FibX refused this quote");
		expect(m.text()).toContain(reason);
		expect(m.text()).not.toMatch(/raise slippage|price moved/i);
	});

	it("opens the picker on the side whose token is not on the chain", async () => {
		const m = await openApp({
			terms: { from: "ETH", to: "XYZ", amount: "1", slippage: 0.5 },
			quote: null,
			quoteError: {
				code: "TOKEN_NOT_SUPPORTED",
				message: 'Token "XYZ" not found on base.',
				details: { token: "XYZ" },
			},
		});
		expect(m.text()).toContain('"XYZ" is not on this chain');
		await m.press("[data-action=pick-another]");
		await m.press('[data-token="DAI"]');
		expect(m.q("[data-action=pick-from]").textContent).toContain("ETH");
		expect(m.q("[data-action=pick-to]").textContent).toContain("DAI");
	});

	it("describes an approval as the wallet will show it", async () => {
		const withApproval = { swap_tokens: simulation({ requiresApproval: true }) };
		const phone = await openApp({}, withApproval);
		await phone.press();
		expect(phone.text()).toContain("your wallet asks about each");
		phone.unmount();

		const key = await openApp({ auth: auth({ sessionType: "private-key" }) }, withApproval);
		await key.press();
		expect(key.text()).toContain("two transactions");
		expect(key.text()).not.toContain("wallet asks");
	});

	/** The swap itself fails like this, after an approval that was asked for or not. */
	const failsWith = (error: ReturnType<typeof fail>) => ({
		swap_tokens: ({ simulate }: Record<string, unknown>) =>
			simulate ? simulation({ requiresApproval: true }) : error,
	});
	const HASH = `0x${"a".repeat(64)}`;

	// The router may take the tokens from then on, and the error is about the swap.
	it.each(["PRICE_MOVED", "WALLET_REJECTED", "POLICY_BLOCKED", "RPC_ERROR"])(
		"says that the approval went through before %s",
		async (code) => {
			const note = ` The approval before it went through (${HASH}), so another try starts from there. To take it back: \`fibx revoke 0xtoken\`.`;
			const approval = { txHash: HASH, status: "confirmed" };
			const m = await openApp({}, failsWith(fail(code, `It failed.${note}`, { approval })));
			await m.press();
			await m.press();
			expect(m.text()).toContain("the router may spend 1 ETH from this wallet");
			expect(m.q(`[title="${HASH}"]`).textContent).toBe("0xaaaa…aaaa");
			// In this card's words, and once.
			expect(m.text()).not.toContain("fibx revoke");
			expect(m.text()).not.toContain(HASH);
			expect(m.app.contexts.at(-1)).toContain(`tx ${HASH}`);
		}
	);

	// It used to wonder aloud whenever there had been one to send.
	it("says nothing of an approval that did not go through", async () => {
		const m = await openApp({}, failsWith(fail("WALLET_REJECTED", "Rejected.")));
		await m.press();
		await m.press();
		expect(m.text()).toContain("The swap was not sent.");
		expect(m.text()).not.toMatch(/approval|router/);
	});

	// No endpoint on Monad can run an approval and the swap after it in a row.
	it("does not call it a simulated swap when only the approval was", async () => {
		const partly = simulation({ requiresApproval: true, simulated: "approval only" });
		const m = await openApp({}, { swap_tokens: partly });
		await m.press();
		expect(m.intent()).toBe("swap");
		expect(m.text()).toContain("Only the approval could be tried out");
		expect(m.text()).toContain("can still fail");
		expect(m.q("[role=status]").textContent).toContain("Only the approval could be simulated");
	});

	it("explains itself in place of the explorer link when the host refuses to open it", async () => {
		for (const openLink of [
			async () => ({ isError: true }),
			async () => {
				throw new Error("bridge unavailable");
			},
		]) {
			const m = await openApp();
			m.app.openLink = openLink;
			await m.press();
			await m.press();
			await m.after(1000);
			await m.press("[data-action=explorer]");
			expect(m.container.querySelector("[data-action=explorer]")).toBeNull();
			expect(m.text()).toContain("can't open links");
			expect(m.text()).toContain("0xhash");
			m.unmount();
		}
	});
});
