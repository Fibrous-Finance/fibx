// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { copyText, Pairing } from "./pairing.js";
import { fail, fakeApp, mount } from "./test-utils.js";

const PAIRING = {
	uri: "wc:abc@2?relay-protocol=irn&symKey=1",
	qrDataUri: "data:image/png;base64,x",
	pairingId: "p1",
};

type Props = Partial<Parameters<typeof Pairing>[0]>;
/** Nobody is signed in, and nothing around the view cares. */
const view = (props: Pick<Parameters<typeof Pairing>[0], "app"> & Props) => (
	<Pairing
		shown={{ walletAddress: null, sessionType: null }}
		refresh={async () => null}
		onLeave={() => {}}
		onOutdated={() => {}}
		announce={() => {}}
		{...props}
	/>
);

const clipboard = (value: unknown) =>
	Object.defineProperty(navigator, "clipboard", { value, configurable: true });

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	document.body.innerHTML = "";
});

describe("copyText", () => {
	it("uses the async clipboard when the host allows it", async () => {
		const writeText = vi.fn(async () => {});
		clipboard({ writeText });
		expect(await copyText("wc:x")).toBe("clipboard");
		expect(writeText).toHaveBeenCalledWith("wc:x");
	});

	// The legacy path usually survives a sandbox that blocks the modern one.
	it("falls back to execCommand when the clipboard rejects", async () => {
		clipboard({ writeText: async () => Promise.reject(new Error("denied")) });
		document.execCommand = vi.fn(() => true);
		expect(await copyText("wc:x")).toBe("execCommand");
	});

	it("reports unavailable when both paths fail", async () => {
		clipboard(undefined);
		document.execCommand = vi.fn(() => false);
		expect(await copyText("wc:x")).toBe("unavailable");
	});
});

describe("Pairing", () => {
	/** Up to the QR code, against a wallet that answers with `status`. */
	async function paired(status: () => unknown = () => ({ status: "pending" })) {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const app = fakeApp({ app_connect_wallet: PAIRING, get_connect_status: status });
		const refresh = vi.fn(async () => null);
		const onLeave = vi.fn();
		const m = mount(view({ app, refresh, onLeave }));
		await vi.advanceTimersByTimeAsync(0);
		refresh.mockClear();
		m.click("button[data-action=connect]");
		await vi.advanceTimersByTimeAsync(0);
		return { ...m, app, refresh, onLeave };
	}

	it("shows the QR code and the link it stands for", async () => {
		const m = await paired();
		expect(m.q("img.qr").getAttribute("src")).toBe(PAIRING.qrDataUri);
		const link = m.q<HTMLTextAreaElement>("textarea");
		expect(link.value).toBe(PAIRING.uri);
		expect(link.getAttribute("aria-label")).toBe("Pairing link");
	});

	// A button that vanished without a word read as broken. The reason takes its
	// place, and the focus it had.
	it("turns a control the host refuses into the reason, where it was", async () => {
		clipboard(undefined);
		document.execCommand = vi.fn(() => false);
		const m = await paired();
		m.click("button[data-action=copy]");
		await vi.advanceTimersByTimeAsync(0);
		expect(m.container.querySelector("button[data-action=copy]")).toBeNull();
		expect(document.activeElement?.textContent).toContain("Clipboard unavailable");

		m.app.openLink = async () => ({ isError: true });
		m.click("button[data-action=open-wallet]");
		await vi.advanceTimersByTimeAsync(0);
		expect(document.activeElement?.textContent).toContain("can't open wallet links");
		expect(m.q("img.qr").getAttribute("src")).toBe(PAIRING.qrDataUri);
	});

	it("keeps the QR code when opening the wallet link throws", async () => {
		const m = await paired();
		m.app.openLink = async () => {
			throw new Error("bridge unavailable");
		};
		m.click("button[data-action=open-wallet]");
		await vi.advanceTimersByTimeAsync(0);
		expect(m.text()).toContain("scan the QR or copy the link");
	});

	it("gives the wallet's own reason when it turns the pairing down", async () => {
		const m = await paired(() => ({
			status: "failed",
			error: "Wallet did not approve the connection: User rejected.",
		}));
		await vi.advanceTimersByTimeAsync(1000);
		expect(m.q("[role=alert]").textContent).toContain("User rejected.");
		expect(m.q("button[data-action=connect]").textContent).toBe("Connect a wallet");
	});

	it("explains a pairing that could not be opened", async () => {
		const app = fakeApp({
			app_connect_wallet: fail("WALLET_ERROR", "Could not open a WalletConnect pairing."),
		});
		const m = mount(view({ app }));
		m.click("button[data-action=connect]");
		await m.flush();
		expect(m.q("[role=alert]").textContent).toContain(
			"Could not open a WalletConnect pairing."
		);
	});

	it("reads the session and leaves once the wallet has approved", async () => {
		const m = await paired(() => ({ status: "connected", address: "0x1" }));
		await vi.advanceTimersByTimeAsync(1000);
		expect(m.refresh).toHaveBeenCalledOnce();
		expect(m.onLeave).toHaveBeenCalledOnce();
	});

	// A pairing stays open for five minutes. This used to call it expired after
	// two, and an approval in between went unnoticed.
	it("waits as long as a wallet can still approve", async () => {
		let status = "pending";
		const m = await paired(() => ({ status }));
		await vi.advanceTimersByTimeAsync(290_000);
		expect(m.text()).toContain("waiting for the wallet");
		status = "connected";
		await vi.advanceTimersByTimeAsync(1000);
		expect(m.onLeave).toHaveBeenCalledOnce();
	});

	/** get_connect_status, by its turn: `null` is a look that never got through. */
	const inTurn = (...answers: (string | null)[]) => {
		let look = 0;
		return () => {
			const status = answers[Math.min(look++, answers.length - 1)];
			if (status === null) throw new Error("MCP error -32001: Request timed out");
			return { status };
		};
	};

	// The request stays open on the phone whatever the host drops.
	it("goes on waiting when a look does not get through", async () => {
		const m = await paired(
			inTurn("pending", null, null, "pending", null, null, null, null, "connected")
		);
		await vi.advanceTimersByTimeAsync(8000);
		expect(m.text()).toContain("waiting for the wallet");
		await vi.advanceTimersByTimeAsync(1000);
		expect(m.onLeave).toHaveBeenCalledOnce();
	});

	it("gives up when nothing gets through any more", async () => {
		const m = await paired(inTurn("pending", null));
		await vi.advanceTimersByTimeAsync(10_000);
		expect(m.q("[role=alert]").textContent).toContain("No answer in time");
		expect(m.app.calls.filter((c) => c.name === "get_connect_status")).toHaveLength(6);
	});

	it("says so when the time is up, and can start again", async () => {
		const m = await paired();
		await vi.advanceTimersByTimeAsync(310_000);
		expect(m.text()).toContain("expired");
		m.click("button[data-action=pair-again]");
		await vi.advanceTimersByTimeAsync(0);
		expect(m.app.calls.filter((c) => c.name === "app_connect_wallet")).toHaveLength(2);
	});
});
