import { beforeEach, describe, expect, it } from "vitest";
import { maxUint256, parseEther } from "viem";
import { FakeNetwork } from "../../testing/network.js";
import { FRIEND, resetMachine } from "../../testing/wallet.js";
import { getHistory } from "./history.js";
import { recordActivity, updateActivity, type Activity } from "./log.js";

const HASH = `0x${"a".repeat(64)}`;
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

let network: FakeNetwork;

beforeEach(() => {
	resetMachine();
	network = new FakeNetwork().install();
});

const signed = (entry: Partial<Activity>, minute = 0) =>
	recordActivity(
		{ chain: "base", kind: "send", asset: "native", amount: "0", spends: true, ...entry },
		new Date(`2026-12-23T12:${String(minute).padStart(2, "0")}:00Z`)
	);

describe("getHistory", () => {
	it("says what was signed in tokens and symbols, with a link to the outcome", async () => {
		const id = signed({ asset: USDC, amount: "1500000", recipient: FRIEND });
		updateActivity(id, { hash: HASH });

		await expect(getHistory(10)).resolves.toEqual([
			{
				at: "2026-12-23T12:00:00.000Z",
				chain: "base",
				action: "send",
				amount: "1.5",
				token: "USDC",
				recipient: FRIEND,
				txHash: HASH,
				explorer: `https://basescan.org/tx/${HASH}`,
			},
		]);
	});

	it("has the newest first, and no more of them than asked for", async () => {
		for (const minute of [1, 2, 3]) signed({ amount: `${parseEther(`${minute}`)}` }, minute);

		const amounts = (await getHistory(2)).map(({ amount, token }) => `${amount} ${token}`);

		expect(amounts).toEqual(["3 ETH", "2 ETH"]);
	});

	it("can keep to one chain", async () => {
		signed({ chain: "base" });
		signed({ chain: "monad", amount: `${parseEther("5")}` });

		await expect(getHistory(10, "monad")).resolves.toMatchObject([
			{ chain: "monad", amount: "5", token: "MON" },
		]);
	});

	// 115792089237316195423570985008687907853269984665640564039457.58 USDC.
	it("puts the largest number there is in words", async () => {
		signed({ kind: "approve", asset: USDC, amount: `${maxUint256}` });
		signed({ kind: "withdraw", asset: USDC, amount: `${maxUint256}` });

		const said = (await getHistory(10)).map(({ action, amount }) => `${action} ${amount}`);

		expect(said).toEqual(["withdraw all", "approve unlimited"]);
	});

	// A crash between the signature and its answer. That it may be out there is
	// the very thing to know about it.
	it("lists one whose hash was never learned", async () => {
		signed({});

		const [item] = await getHistory(10);

		expect(item).not.toHaveProperty("txHash");
		expect(item).not.toHaveProperty("explorer");
	});

	// What an unattended wallet did must not take a third party to find out.
	it("still answers without the token list, by address", async () => {
		network.down.add("graph.fibrous.finance");
		signed({ asset: USDC, amount: "1500000" });

		await expect(getHistory(10)).resolves.toMatchObject([
			{ amount: "1500000 base units", token: USDC },
		]);
	}, 15_000);
});
