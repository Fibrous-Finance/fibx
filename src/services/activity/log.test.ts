import { appendFileSync, chmodSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { ErrorCode } from "../../lib/errors.js";
import { FRIEND, resetMachine, WALLET } from "../../testing/wallet.js";
import {
	activityPath,
	readActivity,
	recordActivity,
	spentInLastDay,
	updateActivity,
	type Activity,
} from "./log.js";

const HASH = `0x${"a".repeat(64)}`;
const NOW = new Date("2026-12-23T12:00:00.000Z");
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

const payment = (overrides: Partial<Activity> = {}) => ({
	chain: "base",
	from: WALLET,
	to: FRIEND,
	kind: "send",
	asset: "native",
	amount: "5",
	recipient: FRIEND,
	spends: true,
	...overrides,
});

beforeEach(resetMachine);

describe("the record of what was signed", () => {
	it("is empty on a machine that has signed nothing", () => {
		expect(readActivity()).toEqual([]);
	});

	it("keeps the order, and what was learned of each later", () => {
		const first = recordActivity(payment(), NOW);
		const second = recordActivity(payment({ amount: "6" }), NOW);
		updateActivity(second, { hash: HASH });

		expect(readActivity()).toEqual([
			{ id: first, at: NOW.toISOString(), ...payment() },
			{ id: second, at: NOW.toISOString(), ...payment({ amount: "6" }), hash: HASH },
		]);
	});

	it("drops one that turned out not to be signed", () => {
		const rejected = recordActivity(payment(), NOW);
		const sent = recordActivity(payment(), NOW);
		updateActivity(rejected, { void: true });

		expect(readActivity().map(({ id }) => id)).toEqual([sent]);
	});

	// Whom this wallet pays is nobody else's business on a shared machine.
	it("is readable by its owner only, also when it was not before", () => {
		recordActivity(payment(), NOW);
		expect(statSync(activityPath()).mode & 0o777).toBe(0o600);

		chmodSync(activityPath(), 0o644);
		recordActivity(payment(), NOW);
		expect(statSync(activityPath()).mode & 0o777).toBe(0o600);
	});
});

/**
 * Skipping a line would count what it spent as nothing, which is the one way a
 * 24-hour limit must not fail.
 */
describe("a damaged record", () => {
	const good = { id: "1", at: NOW.toISOString(), ...payment() };

	it.each<[string, string]>([
		["a line that is not JSON", "oops"],
		["half a line, and more after it", JSON.stringify(good).slice(0, 60)],
		["a line of another shape", "[]"],
		["an entry without its amount spelled right", JSON.stringify({ ...good, amount: "5.5" })],
		["an entry from no particular time", JSON.stringify({ ...good, at: "yesterday" })],
		["an entry that lost a field", JSON.stringify({ ...good, spends: undefined })],
	])("is an error, not a shorter one: %s", (_what, line) => {
		mkdirSync(dirname(activityPath()), { recursive: true });
		writeFileSync(activityPath(), `${JSON.stringify(good)}\n`);
		expect(readActivity()).toHaveLength(1);
		appendFileSync(activityPath(), `${line}\n`);

		expect(() => readActivity()).toThrow(
			expect.objectContaining({
				code: ErrorCode.VALIDATION_ERROR,
				message: expect.stringContaining(activityPath()),
			})
		);
	});
});

/**
 * A disk that is full takes half of a line, and then every transaction under a
 * 24-hour limit was refused for good. Nothing was ever signed for that half: the
 * line is written first.
 */
describe("a record that was cut short", () => {
	const half = '{"id":"2","at":"2026-12-23T12:0';

	it("ends before the half line", () => {
		const whole = recordActivity(payment(), NOW);
		appendFileSync(activityPath(), half);

		expect(readActivity().map(({ id }) => id)).toEqual([whole]);
	});

	it("goes on after it with the next one", () => {
		const whole = recordActivity(payment(), NOW);
		appendFileSync(activityPath(), half);

		const next = recordActivity(payment(), NOW);
		updateActivity(next, { hash: HASH });

		expect(readActivity().map(({ id, hash }) => [id, hash])).toEqual([
			[whole, undefined],
			[next, HASH],
		]);
	});

	it("is empty when there was only that", () => {
		mkdirSync(dirname(activityPath()), { recursive: true });
		writeFileSync(activityPath(), half);

		expect(readActivity()).toEqual([]);
	});
});

describe("spentInLastDay", () => {
	const HOUR = 60 * 60 * 1000;
	const ago = (ms: number) => new Date(NOW.getTime() - ms);
	const spent = (chain = "base", asset = "native") =>
		spentInLastDay(readActivity(), { chain, asset, amount: 0n }, NOW);

	it("counts a day back from now, whatever the calendar says", () => {
		recordActivity(payment({ amount: "1" }), ago(24 * HOUR));
		recordActivity(payment({ amount: "10" }), ago(24 * HOUR - 1));
		recordActivity(payment({ amount: "100" }), NOW);

		expect(spent()).toBe(110n);
	});

	// A clock set back would otherwise hide what was just spent.
	it("counts what a wrong clock dated in the future", () => {
		recordActivity(payment(), ago(-HOUR));

		expect(spent()).toBe(5n);
	});

	it("counts only this chain, this asset, and what left the wallet", () => {
		recordActivity(payment(), NOW);
		recordActivity(payment({ chain: "monad" }), NOW);
		recordActivity(payment({ asset: USDC, amount: "7" }), NOW);
		recordActivity(payment({ kind: "approve", asset: USDC, spends: false }), NOW);

		expect(spent()).toBe(5n);
		expect(spent("base", `0x${USDC.slice(2).toUpperCase()}`)).toBe(7n);
		expect(spent("hyperevm")).toBe(0n);
	});

	it("is exact past what a number can hold", () => {
		const huge = 10n ** 30n + 1n;
		recordActivity(payment({ amount: huge.toString() }), NOW);
		recordActivity(payment({ amount: huge.toString() }), NOW);

		expect(spent()).toBe(2n * huge);
	});

	/** A node refused the first one, and the same payment was signed again. */
	describe("counts what shares a nonce once, since only one of them can land", () => {
		const next = (amount: bigint, over: { from?: string; nonce?: number } = {}) =>
			spentInLastDay(
				readActivity(),
				{ chain: "base", asset: "native", from: WALLET, nonce: 7, amount, ...over },
				NOW
			);
		beforeEach(() => {
			recordActivity(payment({ amount: "80", nonce: 7 }), NOW);
			recordActivity(payment({ amount: "3", nonce: 6 }), NOW);
		});

		it("the larger one", () => {
			expect(next(80n)).toBe(3n);
			// 80 can still land in its place, 70 more than this one takes.
			expect(next(10n)).toBe(3n + 70n);
			expect(next(90n)).toBe(3n);
			recordActivity(payment({ amount: "20", nonce: 7 }), NOW);
			expect(spent()).toBe(83n);
		});

		it("and nothing else", () => {
			expect(next(80n, { nonce: 8 })).toBe(83n);
			expect(next(80n, { nonce: undefined })).toBe(83n);
			expect(next(80n, { from: FRIEND })).toBe(83n);
		});
	});
});
