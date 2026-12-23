// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PolicySection } from "./policy.js";
import { fail, fakeApp, mount } from "./test-utils.js";
import type { PolicyState } from "./types.js";

const ABSENT: PolicyState = { state: "absent", path: "/p", message: "No signing policy is set." };
const ACTIVE: PolicyState = {
	state: "active",
	path: "/p",
	lines: [
		{ rule: "allowedChains", values: ["base", "monad"] },
		{ rule: "base.maxValue", values: ["0.05"] },
		{ rule: "base.maxToken.USDC", values: ["500"] },
	],
};
const UNREADABLE: PolicyState = { state: "unreadable", path: "/p", message: "Cannot be read." };

type Props = Partial<Parameters<typeof PolicySection>[0]>;

function section(initial: PolicyState, answers: Record<string, unknown> = {}, props: Props = {}) {
	const app = fakeApp({ get_policy: initial, ...answers });
	const draw = (over: Props = {}) => (
		<PolicySection
			app={app}
			initial={initial}
			isReplay={false}
			isOnlyBound={false}
			chain="base"
			refusals={0}
			writesDisabled={false}
			announce={() => {}}
			{...props}
			{...over}
		/>
	);
	const m = mount(draw());
	return {
		...m,
		app,
		/** Draws it again, as the shell does when one of these changes. */
		update: async (over: Props) => {
			m.rerender(draw(over));
			await settle();
		},
		press: async (selector: string) => {
			m.click(selector);
			await settle();
		},
		writes: () => app.calls.filter((c) => c.name !== "get_policy"),
	};
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const TOGGLE = "button[data-action=toggle-policy]";

async function opened(...args: Parameters<typeof section>) {
	const m = section(...args);
	await m.press(TOGGLE);
	return m;
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(() => {
	vi.useRealTimers();
	document.body.innerHTML = "";
});

describe("reading the policy", () => {
	it("starts closed, with its state in one line", () => {
		const m = section(ABSENT);
		expect(m.text()).toBe("Signing policynone set");
		expect(m.app.calls).toEqual([]);
	});

	it("draws every rule the way the server spells it", async () => {
		const m = await opened(ACTIVE);
		const rules = [...m.container.querySelectorAll("li")].map((li) =>
			[...li.querySelectorAll(".mono span, .rule-name")].map((el) => el.textContent)
		);
		expect(rules).toEqual([
			["allowedChains", "base", "monad"],
			["base.maxValue", "0.05"],
			["base.maxToken.USDC", "500"],
		]);
	});

	it("shows how much of a daily limit is gone, again after each swap", async () => {
		const daily = (used: string): PolicyState => ({
			state: "active",
			path: "/p",
			lines: [{ rule: "base.dailyValue", values: ["0.2"], used }],
		});
		let used = "0.05";
		const m = await opened(daily("0"), { get_policy: () => daily(used) });
		expect(m.text()).toContain("0.05 used in the last 24 hours");
		await m.update({ writesDisabled: true });
		used = "0.15";
		await m.update({ writesDisabled: false });
		expect(m.text()).toContain("0.15 used in the last 24 hours");
	});

	// The CLI writes the same file.
	it("reads the file again when it is opened", async () => {
		const m = await opened(ACTIVE, { get_policy: ABSENT });
		expect(m.text()).toContain("none set");
		expect(m.text()).not.toContain("maxValue0.05");
	});

	// "none set" for a policy that was set since says that nothing holds the wallet.
	it("says nothing from an old snapshot before it has read the file", async () => {
		const m = section(ABSENT, { get_policy: ACTIVE }, { isReplay: true });
		expect(m.text()).toBe("Signing policy");
		await settle();
		expect(m.text()).toBe("Signing policyactive");
	});

	it("says that it could not read it, also while it is closed", async () => {
		const unanswered = fail("RPC_ERROR", "It did not answer.");
		const m = section(ACTIVE, { get_policy: unanswered }, { isReplay: true });
		await settle();
		expect(m.text()).not.toContain("active");
		expect(m.q("[role=alert]").textContent).toContain("It did not answer.");
	});

	// A flag latched: once set, a second refusal after the section was closed
	// changed nothing, and the refused swap explained itself nowhere.
	it("opens on every refusal, not only the first", async () => {
		const m = section(ACTIVE);
		await m.update({ refusals: 1 });
		expect(m.container.querySelector("form")).not.toBeNull();
		await m.press(TOGGLE);
		expect(m.container.querySelector("form")).toBeNull();
		await m.update({ refusals: 2 });
		expect(m.container.querySelector("form")).not.toBeNull();
	});

	it("says on an imported key that nothing else is a limit", async () => {
		const m = await opened(ABSENT, {}, { isOnlyBound: true });
		expect(m.text()).toContain("the only limit there can be");
	});

	it("offers nothing on a file it cannot read but to remove it", async () => {
		const m = await opened(UNREADABLE);
		expect(m.q("[role=alert]").textContent).toContain("/p");
		expect(m.container.querySelector("form")).toBeNull();
		expect(m.container.querySelector("[data-action=wipe]")).not.toBeNull();
	});
});

describe("setting a rule", () => {
	const set = { app_set_policy_rule: { ok: true } };

	it.each([
		["maxValue", {}, "0.05", "base.maxValue"],
		["dailyValue", { "Chain of the rule": "monad" }, "20", "monad.dailyValue"],
		["maxSlippage", {}, "1", "maxSlippage"],
		["allowedChains", {}, "base,monad", "allowedChains"],
		["maxToken", { Token: "USDC" }, "500", "base.maxToken.USDC"],
	])("composes the name of a %s rule", async (kind, fields, value, rule) => {
		const m = await opened(ABSENT, set);
		m.choose("select[aria-label=Rule]", kind);
		await settle();
		for (const [label, entry] of Object.entries(fields)) {
			const field = `[aria-label^="${label}"]`;
			if (m.q(field).tagName === "SELECT") m.choose(field, entry);
			else m.type(field, entry);
		}
		m.type("input[aria-label=Value]", value);
		await settle();
		await m.press("button[type=submit]");
		expect(m.writes()).toEqual([{ name: "app_set_policy_rule", args: { rule, value } }]);
	});

	// Listing a token's contract here once passed for a limit on who gets it.
	it("says what each list bounds, and claims nothing more", async () => {
		const m = await opened(ABSENT);
		// In no text and no tooltip.
		expect(m.container.innerHTML).not.toMatch(/allowedDestinations to bound/);
		const bounds = async (kind: string) => {
			m.choose("select[aria-label=Rule]", kind);
			await settle();
			return m.q("#rule-bounds").textContent;
		};
		expect(await bounds("allowedRecipients")).toMatch(/may receive ETH or tokens/);
		expect(await bounds("allowedDestinations")).toMatch(
			/token's contract, so this does not limit who receives it/
		);
		expect(await bounds("maxValue")).toMatch(/does not see tokens/);
	});

	it("asks for the token of a token rule instead of sending half a name", async () => {
		const m = await opened(ABSENT, set);
		m.choose("select[aria-label=Rule]", "dailyToken");
		m.type("input[aria-label=Value]", "500");
		await settle();
		await m.press("button[type=submit]");
		expect(m.writes()).toEqual([]);
		expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^Token/);
	});

	it("shows what the file holds afterwards, not what it sent", async () => {
		const m = await opened(ABSENT, { ...set, get_policy: ACTIVE });
		m.type("input[aria-label=Value]", "0.07");
		await settle();
		await m.press("button[type=submit]");
		expect(m.text()).toContain("0.05");
		expect(m.text()).not.toContain("0.07");
	});

	it("writes once for two submits", async () => {
		const m = await opened(ABSENT, { app_set_policy_rule: () => new Promise(() => {}) });
		m.type("input[aria-label=Value]", "0.05");
		await settle();
		m.click("button[type=submit]");
		m.click("button[type=submit]");
		await m.press("button[type=submit]");
		expect(m.writes()).toHaveLength(1);
	});

	it("repeats the server's reason when it refuses a value", async () => {
		const m = await opened(ABSENT, {
			app_set_policy_rule: fail("VALIDATION_ERROR", '"lots" is not a number.'),
		});
		m.type("input[aria-label=Value]", "lots");
		await settle();
		await m.press("button[type=submit]");
		expect(m.q("[role=alert]").textContent).toContain('"lots" is not a number.');
		expect(m.q<HTMLInputElement>("input[aria-label=Value]").value).toBe("lots");
	});
});

describe("removing", () => {
	it("removes one rule by its own name, and does not lose the focus with it", async () => {
		let policy: PolicyState = ACTIVE;
		const m = await opened(ACTIVE, {
			get_policy: () => policy,
			app_clear_policy_rule: () => {
				policy = ABSENT;
				return { ok: true };
			},
		});
		const button = m.q<HTMLButtonElement>('button[aria-label="Remove base.maxToken.USDC"]');
		button.focus();
		button.click();
		await settle();
		await settle();
		expect(m.writes()[0]?.args).toEqual({ rule: "base.maxToken.USDC" });
		expect(document.activeElement).toBe(m.q(TOGGLE));
	});

	// On an imported key it is the only bound there is.
	it("asks before removing all of it, with the focus on Keep", async () => {
		const m = await opened(ACTIVE, { app_clear_policy_rule: { ok: true } });
		await m.press("[data-action=wipe]");
		expect(m.writes()).toEqual([]);
		expect(document.activeElement).toBe(m.q("[data-action=wipe-keep]"));
		expect(m.q("[data-action=wipe-confirm]").className).toContain("danger");
		expect(m.q("[data-action=wipe-keep]").className).not.toContain("danger");
		await m.press("[data-action=wipe-confirm]");
		expect(m.writes()).toEqual([{ name: "app_clear_policy_rule", args: { all: true } }]);
	});

	// The answer was lost and the file is gone. "active" would be a limit that
	// does not exist.
	it("shows the policy as it is after a removal that seemed to fail", async () => {
		let policy: PolicyState = ACTIVE;
		const m = await opened(ACTIVE, {
			get_policy: () => policy,
			app_clear_policy_rule: () => {
				policy = ABSENT;
				throw new Error("MCP error -32001: Request timed out");
			},
		});
		await m.press("[data-action=wipe]");
		await m.press("[data-action=wipe-confirm]");
		expect(m.q(".pill").textContent).toBe("none set");
		expect(m.text()).toContain("No answer in time");
	});
});
