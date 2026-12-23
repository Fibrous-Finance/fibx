// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { TokenPicker } from "./picker.js";
import { fakeApp, mount } from "./test-utils.js";

const TOKENS = {
	chain: "base",
	tokens: [
		{ symbol: "ZRO", name: "LayerZero", address: "0x1", decimals: 18 },
		{ symbol: "USDC", name: "USD Coin", address: "0x2", decimals: 6 },
		{ symbol: "ETH", name: "Ether", address: "0x3", decimals: 18 },
	],
};

type Props = Partial<Parameters<typeof TokenPicker>[0]>;
const picker = (props: Props) => (
	<TokenPicker
		app={fakeApp({ list_tokens: TOKENS })}
		chain="base"
		announce={() => {}}
		onPick={() => {}}
		onClose={() => {}}
		{...props}
	/>
);
async function open(props: Props = {}) {
	const m = mount(picker(props));
	await m.flush();
	return {
		...m,
		symbols: () =>
			[...m.container.querySelectorAll("[data-token]")].map((el) =>
				el.getAttribute("data-token")
			),
	};
}

afterEach(() => {
	document.body.innerHTML = "";
});

describe("TokenPicker", () => {
	it("lists the chain's tokens, popular first", async () => {
		const app = fakeApp({ list_tokens: TOKENS });
		const m = await open({ app });
		expect(m.symbols()).toEqual(["ETH", "USDC", "ZRO"]);
		expect(app.calls).toEqual([{ name: "list_tokens", args: { chain: "base" } }]);
	});

	it("filters as the user types, and says when nothing is left", async () => {
		const announce = vi.fn();
		const m = await open({ announce });
		m.type("input[type=search]", "layer");
		await m.flush();
		expect(m.symbols()).toEqual(["ZRO"]);
		m.type("input[type=search]", "nope");
		await m.flush();
		expect(m.text()).toContain('No token matches "nope"');
		await vi.waitFor(() => expect(announce).toHaveBeenCalledWith('No token matches "nope".'));
	});

	it("reports the picked token and does not list the excluded one", async () => {
		const onPick = vi.fn();
		const m = await open({ exclude: "eth", onPick });
		expect(m.symbols()).not.toContain("ETH");
		m.click('[data-token="USDC"]');
		expect(onPick).toHaveBeenCalledWith(TOKENS.tokens[1]);
	});

	it("takes the focus into the search field, and closes on Escape from anywhere in it", async () => {
		const onClose = vi.fn();
		const m = await open({ onClose });
		expect(document.activeElement).toBe(m.q("input[type=search]"));
		m.q('[data-token="ZRO"]').dispatchEvent(
			new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
		);
		expect(onClose).toHaveBeenCalledOnce();
	});

	it("does not show or restore the previous chain's tokens after a network change", async () => {
		let answerBase!: (value: typeof TOKENS) => void;
		const base = new Promise<typeof TOKENS>((resolve) => {
			answerBase = resolve;
		});
		const hyper = {
			chain: "hyperevm",
			tokens: [{ symbol: "HYPE", name: "Hyperliquid", address: "0x4", decimals: 18 }],
		};
		const app = fakeApp({
			list_tokens: ({ chain }: { chain?: unknown }) => (chain === "base" ? base : hyper),
		});
		const m = await open({ app });
		m.rerender(picker({ app, chain: "hyperevm" }));
		await vi.waitFor(() => expect(m.symbols()).toEqual(["HYPE"]));
		answerBase(TOKENS);
		await m.flush();
		expect(m.symbols()).toEqual(["HYPE"]);
	});

	it("explains a failed list instead of an empty box", async () => {
		const m = await open({ app: fakeApp({ list_tokens: new Error("Network error") }) });
		expect(m.q("[role=alert]").textContent).toContain("Network error");
	});
});
