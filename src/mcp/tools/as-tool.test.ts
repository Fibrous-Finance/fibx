import { afterEach, describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { readJson } from "../../testing/mcp.js";
import { asWriteTool } from "./as-tool.js";

const HASH = `0x${"a".repeat(64)}`;

/** A tool whose every call ends when the test says so, and how. */
function payment() {
	const calls: { pay: () => void; fail: (error: Error) => void }[] = [];
	const tool = asWriteTool(
		async ({ to }: { to: string; simulate?: boolean }) => [to],
		({ simulate }) =>
			simulate
				? Promise.resolve({ mode: "SIMULATION" })
				: new Promise<object>((resolve, reject) => {
						calls.push({ pay: () => resolve({ txHash: HASH }), fail: reject });
					})
	);
	/** What a client that asks for progress is told. */
	const progress: (string | undefined)[] = [];
	const asking = {
		_meta: { progressToken: 1 },
		sendNotification: async ({ params }: { params: { message?: string } }) =>
			void progress.push(params.message),
	};
	const call = (
		args: { to: string; simulate?: boolean },
		signal = new AbortController().signal
	) => tool(args, { ...asking, signal } as unknown as Parameters<typeof tool>[1]);
	return { calls, call, progress };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 5));
const saysNothingWasSent = (result: CallToolResult) =>
	JSON.stringify(result.content[0]).includes("Nothing was sent now");

/** A client that stops waiting, as every client does after a minute or so. */
function impatient() {
	const client = new AbortController();
	return { signal: client.signal, leave: () => client.abort("timed out") };
}

afterEach(() => void vi.useRealTimers());

/**
 * The Python SDK 1.x stops waiting and says nothing, and crewAI on top of it calls
 * again by itself. Three calls with a timeout of 5 s made three payments.
 */
describe("the same request again, from a client that timed out in silence", () => {
	const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

	it("gets the answer that may not have arrived, and then can be sent", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { calls, call } = payment();
		const first = call({ to: "A" });
		await settled();
		later(5_000);
		calls[0]!.pay();
		await first;
		later(60_000);

		const second = await call({ to: "A" });
		expect(saysNothingWasSent(second)).toBe(true);
		expect(readJson(second)).toEqual({ txHash: HASH });

		void call({ to: "A" });
		await settled();
		expect(calls).toHaveLength(2);
	});

	it("gets it, too, when it was refused in the meantime", async () => {
		const { calls, call } = payment();
		const first = call({ to: "A" });
		await settled();
		expect(readJson(await call({ to: "A" }))).toMatchObject({ code: "TX_UNCONFIRMED" });
		calls[0]!.pay();
		await first;

		expect(saysNothingWasSent(await call({ to: "A" }))).toBe(true);
		expect(calls).toHaveLength(1);
	});

	it("is sent when that was a while ago, or nothing had been paid", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { calls, call } = payment();
		const slow = async (end: (one: (typeof calls)[number]) => void) => {
			const running = call({ to: "A" });
			await settled();
			later(5_000);
			end(calls.at(-1)!);
			await running;
		};
		await slow(({ pay }) => pay());
		later(11 * 60_000);
		await slow(({ fail }) => fail(new FibxError(ErrorCode.POLICY_BLOCKED, "No.")));

		void call({ to: "A" });
		await settled();
		expect(calls).toHaveLength(3);
	});

	// It sends nothing, and the first was heard as far as anyone can tell.
	it("does not get in the way of a simulation", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { calls, call } = payment();
		const first = call({ to: "A" });
		await settled();
		later(5_000);
		calls[0]!.pay();
		await first;

		expect(readJson(await call({ to: "A", simulate: true }))).toEqual({ mode: "SIMULATION" });
		expect(saysNothingWasSent(await call({ to: "A" }))).toBe(true);
	});
});

describe("the same request again", () => {
	it("waits for a call its client gave up on, and gets that one's answer", async () => {
		const { calls, call, progress } = payment();
		const { signal, leave } = impatient();
		void call({ to: "A" }, signal);
		await settled();
		leave();

		const second = call({ to: "A" });
		await settled();
		expect(calls).toHaveLength(1);
		// Or its client gives up as well: it can take as long as the first one.
		expect(progress).toEqual([expect.stringMatching(/^Waiting for an earlier call/)]);
		calls[0]!.pay();

		const answer = await second;
		expect(saysNothingWasSent(answer)).toBe(true);
		expect(readJson(answer)).toEqual({ txHash: HASH });
	});

	// The wallet did not answer in time, so there is no hash. It may yet be approved.
	it("gets an unknown outcome handed over as well", async () => {
		const { calls, call } = payment();
		const { signal, leave } = impatient();
		const first = call({ to: "A" }, signal);
		await settled();
		leave();
		calls[0]!.fail(new FibxError(ErrorCode.TX_UNCONFIRMED, "The wallet did not answer."));
		await first;

		const answer = await call({ to: "A" });

		expect(answer.isError).toBe(true);
		expect(readJson(answer)).toMatchObject({ code: "TX_UNCONFIRMED" });
		expect(calls).toHaveLength(1);
	});

	it("keeps the answer for a third call when the second gave up too", async () => {
		const { calls, call } = payment();
		const [one, two] = [impatient(), impatient()];
		void call({ to: "A" }, one.signal);
		await settled();
		one.leave();
		const second = call({ to: "A" }, two.signal);
		await settled();
		two.leave();
		calls[0]!.pay();
		await second;

		expect(saysNothingWasSent(await call({ to: "A" }))).toBe(true);
		expect(calls).toHaveLength(1);
	});

	// Some clients time out without a word, and then two calls run at once.
	it("is not sent beside one that is still being waited for", async () => {
		const { calls, call } = payment();
		void call({ to: "A" });
		await settled();

		const answer = await call({ to: "A" });

		expect(readJson(answer)).toMatchObject({
			code: "TX_UNCONFIRMED",
			error: expect.stringContaining("nothing was sent for this one"),
		});
		expect(calls).toHaveLength(1);
	});

	it("is sent again once the first was answered: people do pay twice", async () => {
		const { calls, call } = payment();
		const first = call({ to: "A" });
		await settled();
		calls[0]!.pay();
		await first;

		void call({ to: "A" });
		await settled();
		expect(calls).toHaveLength(2);
	});

	it.each([
		["the policy refused it", new FibxError(ErrorCode.POLICY_BLOCKED, "No.")],
		[
			"a node refused it, though it has a hash",
			new FibxError(ErrorCode.INSUFFICIENT_FUNDS, "No.", { txHash: HASH }),
		],
		[
			"it got no further than its approval",
			new FibxError(ErrorCode.CANCELLED, "No.", {
				approval: { txHash: HASH, status: "confirmed" },
			}),
		],
		[
			"nobody knows what became of its approval",
			new FibxError(ErrorCode.TX_UNCONFIRMED, "No.", {
				txHash: HASH,
				approval: { txHash: HASH, status: "unknown" },
			}),
		],
	])("is sent when nothing had been paid, because %s", async (_why, error) => {
		const { calls, call } = payment();
		const { signal, leave } = impatient();
		const first = call({ to: "A" }, signal);
		await settled();
		leave();
		calls[0]!.fail(error);
		await first;

		void call({ to: "A" });
		await settled();
		expect(calls).toHaveLength(2);
	});

	it("is told about the payment when it only simulates", async () => {
		const { calls, call } = payment();
		const { signal, leave } = impatient();
		const first = call({ to: "A" }, signal);
		await settled();
		leave();
		calls[0]!.pay();
		await first;

		expect(saysNothingWasSent(await call({ to: "A", simulate: true }))).toBe(true);
	});
});

describe("simulations", () => {
	it("do not get in each other's way, or in a payment's", async () => {
		const { calls, call } = payment();

		const both = await Promise.all([1, 2].map(() => call({ to: "A", simulate: true })));
		void call({ to: "A" });
		await settled();
		const meanwhile = await call({ to: "A", simulate: true });

		expect([...both, meanwhile].map(readJson)).toEqual(
			Array.from({ length: 3 }, () => ({ mode: "SIMULATION" }))
		);
		expect(calls).toHaveLength(1);
	});
});

it("holds back nothing else", async () => {
	const { calls, call } = payment();

	void call({ to: "A" });
	void call({ to: "B" });
	await settled();

	expect(calls).toHaveLength(2);
});
