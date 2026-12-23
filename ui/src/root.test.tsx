// @vitest-environment happy-dom
import { App } from "@modelcontextprotocol/ext-apps";
import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Root } from "./root.js";
import { mount, simulation, snapshot } from "./test-utils.js";

const settle = () => vi.advanceTimersByTimeAsync(0);
const answer = (body: unknown) => ({
	content: [
		{ type: "text" as const, text: typeof body === "string" ? body : JSON.stringify(body) },
	],
});

/** The app under a real host, over the SDK's own protocol. */
async function hosted({ handshakes = [true] }: { handshakes?: boolean[] } = {}) {
	const app = new App({ name: "FibX", version: "1.0.0" }, {}, { autoResize: false });
	const bridge = new AppBridge(
		null,
		{ name: "host", version: "0" },
		{ serverTools: {}, updateModelContext: {} }
	);
	const calls: string[] = [];
	bridge.oncalltool = async ({ name, arguments: args }) => {
		calls.push(name);
		if (name === "swap_tokens" && args?.simulate) return answer(simulation());
		return new Promise(() => {});
	};
	bridge.onupdatemodelcontext = async () => ({});
	const [ours, theirs] = InMemoryTransport.createLinkedPair();
	await bridge.connect(theirs);
	const connect = async () => {
		if (!handshakes.shift()) throw new Error("MCP error -32001: Request timed out");
		await app.connect(ours);
	};
	const m = mount(<Root app={app} connect={connect} />);
	await settle();
	return {
		...m,
		bridge,
		calls,
		press: async (action: string) => {
			m.click(`[data-action=${action}]`);
			await settle();
		},
	};
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(() => {
	vi.useRealTimers();
	document.body.innerHTML = "";
});

describe("opening", () => {
	it("draws the card once the host hands over the snapshot", async () => {
		const m = await hosted();
		expect(m.text()).toContain("opening…");
		await m.bridge.sendToolResult(answer(snapshot()));
		await settle();
		expect(m.q("[data-action=primary]").textContent).toBe("Simulate");
	});

	it("offers to try again when the host did not answer the handshake", async () => {
		const m = await hosted({ handshakes: [false, true] });
		expect(m.q("[role=alert]").textContent).toContain("could not reach this chat app");
		await m.press("reconnect");
		await m.bridge.sendToolResult(answer(snapshot()));
		await settle();
		expect(m.q("[data-action=primary]").textContent).toBe("Simulate");
	});

	it("says that opening was cancelled, instead of opening for ever", async () => {
		const m = await hosted();
		await m.bridge.sendToolCancelled({ reason: "user action" });
		await settle();
		expect(m.text()).toContain("Opening FibX was cancelled");
		expect(m.text()).not.toContain("opening…");
	});

	// The SDK's own refusals are a sentence, and used to be parsed as JSON.
	it("explains arguments that the server refused", async () => {
		const m = await hosted();
		const text =
			"MCP error -32602: Input validation error: Invalid arguments for tool open_fibx";
		await m.bridge.sendToolResult({ ...answer(text), isError: true });
		await settle();
		expect(m.q("[role=alert] .pill").textContent).toBe("FibX did not accept this request");
		expect(m.q("details").textContent).toContain(text);
		expect(m.text()).not.toContain("is not valid JSON");
	});

	it("explains a snapshot that could not be taken", async () => {
		const m = await hosted();
		const body = {
			success: false,
			code: "WALLET_ERROR",
			error: "The session file is damaged.",
		};
		await m.bridge.sendToolResult({ ...answer(body), isError: true });
		await settle();
		expect(m.q("[role=alert]").textContent).toContain("The session file is damaged.");
	});
});

describe("once open", () => {
	// Starting over would drop the lock on a swap that is still out.
	it("does not start over when the host repeats the result", async () => {
		const m = await hosted();
		await m.bridge.sendToolResult(answer(snapshot()));
		await settle();
		await m.press("primary");
		await m.press("primary");
		expect(m.q("[data-action=primary]").dataset.intent).toBe("waiting");
		await m.bridge.sendToolResult(answer(snapshot()));
		await settle();
		expect(m.q("[data-action=primary]").dataset.intent).toBe("waiting");
	});

	it("answers the teardown, and leaves nothing running", async () => {
		const m = await hosted();
		await m.bridge.sendToolResult(answer(snapshot()));
		await settle();
		await expect(m.bridge.teardownResource({})).resolves.toEqual({});
		await settle();
		expect(m.text()).toBe("");
		await vi.advanceTimersByTimeAsync(60_000);
		expect(m.calls).toEqual([]);
	});
});
