import { describe, expect, it } from "vitest";
import {
	encodeFunctionData,
	getAddress,
	parseEther,
	parseUnits,
	type Address,
	type Hex,
} from "viem";
import { FRIEND, WALLET } from "../../testing/wallet.js";
import { SUPPORTED_CHAINS } from "../chain/constants.js";
import { encodeApprove, encodeDeposit, encodeTransfer, encodeWithdraw } from "../chain/erc20.js";
import { POOL_ABI } from "../defi/abi/aave.js";
import { AAVE_V3_POOL } from "../defi/constants.js";
import { encodeSwapCalldata } from "../fibrous/route.js";
import { evaluate } from "./evaluate.js";
import { loosens } from "./rules.js";
import { policySchema, type Policy, type PolicyTransaction } from "./types.js";

const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
/** 24 decimals: two caps on it can differ by less than the last decimal of a coin. */
const FINE = "0x1111111111111111111111111111111111111111";
const STRANGER = "0x2222222222222222222222222222222222222222";
const DECIMALS = { [USDC]: 6, [FINE]: 24 };

/**
 * What a model may do to the policy on its own. Each pair is one rule, tight and
 * loose, as close together as the rule can tell apart.
 */
describe("loosens", () => {
	const usdc = (amount: string, address = USDC) => ({
		base: { [address]: { symbol: "USDC", decimals: 6, amount } },
	});
	const pairs: [what: string, tight: Policy, loose: Policy][] = [
		["expiry", { expiry: "2030-01-01" }, { expiry: "2030-01-01T00:00:01Z" }],
		["allowedChains", { allowedChains: ["base"] }, { allowedChains: ["Base", "monad"] }],
		["maxSlippage", { maxSlippage: "1" }, { maxSlippage: "1.000001" }],
		[
			"maxValue",
			{ maxValue: { base: "0.05" } },
			{ maxValue: { base: "0.050000000000000001" } },
		],
		["dailyValue", { dailyValue: { base: "9" } }, { dailyValue: { base: "10" } }],
		["maxToken", { maxToken: usdc("9") }, { maxToken: usdc("9.000001", getAddress(USDC)) }],
		["dailyToken", { dailyToken: usdc("9") }, { dailyToken: usdc("10", getAddress(USDC)) }],
		[
			"allowedRecipients",
			{ allowedRecipients: { base: [FRIEND] } },
			{ allowedRecipients: { base: [STRANGER, FRIEND.toLowerCase()] } },
		],
		[
			"allowedDestinations",
			{ allowedDestinations: { base: [FRIEND] } },
			{ allowedDestinations: { base: [STRANGER, FRIEND.toLowerCase()] } },
		],
	];

	it.each(pairs)(
		"asks about a wider or missing %s, not a narrower or new one",
		(_what, tight, loose) => {
			expect(loosens(tight, loose)).toBe(true);
			expect(loosens(tight, {})).toBe(true);

			expect(loosens(loose, tight)).toBe(false);
			expect(loosens({}, tight)).toBe(false);
			expect(loosens(tight, tight)).toBe(false);
			expect(loosens(loose, loose)).toBe(false);
		}
	);

	// No rule about fees is a limit too: the built-in one, 0.005 ETH on Base.
	it("measures fees against the built-in ceiling where there is no rule", () => {
		const lower: Policy = { maxFee: { base: "0.004" } };
		const higher: Policy = { maxFee: { base: "0.006" } };

		expect(loosens({}, higher)).toBe(true);
		expect(loosens(lower, {})).toBe(true);

		expect(loosens({}, lower)).toBe(false);
		expect(loosens(higher, {})).toBe(false);
	});

	// Neither amount says which cap is the higher one.
	it("asks about a cap whose decimals changed, whatever its amount", () => {
		const cap = (decimals: number, amount: string): Policy => ({
			maxToken: { base: { [USDC]: { symbol: "USDC", decimals, amount } } },
		});

		expect(loosens(cap(6, "100"), cap(18, "1"))).toBe(true);
		expect(loosens(cap(18, "100"), cap(6, "1"))).toBe(true);
	});

	// Compared in the coin's 18 decimals, these two were the same cap.
	it("sees a cap rise by the last of a token's 24 decimals", () => {
		const cap = (amount: string): Policy => ({
			maxToken: { base: { [FINE]: { symbol: "FINE", decimals: 24, amount } } },
		});

		expect(loosens(cap("1"), cap("1.000000000000000000000001"))).toBe(true);
	});

	it("does not let one rule's tightening pay for another's loosening", () => {
		const before: Policy = { maxValue: { base: "1", monad: "1" }, maxSlippage: "5" };

		expect(loosens(before, { maxValue: { base: "0", monad: "2" }, maxSlippage: "0" })).toBe(
			true
		);
	});
});

/** Seeded, so that what fails once fails again (mulberry32). */
function randomFrom(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
	};
}
const random = randomFrom(20261223);
const pick = <T>(options: readonly T[]): T => options[Math.floor(random() * options.length)]!;
const some = <T>(options: readonly T[]): T[] => options.filter(() => random() < 0.5);

const CHAINS = ["base", "monad"] as const;
const spelled = (address: string) =>
	pick([address, getAddress(address), `0x${address.slice(2).toUpperCase()}`]);
const amount = () => pick(["0", "0.004", "0.006", "1", "1.00000000000000000001", "1.5", "2"]);
/** Often nothing: a rule that comes or goes is the change that matters most. */
const maybe = <T>(value: T): T | undefined => (random() < 0.4 ? value : undefined);

function perChain<T>(value: () => T): Partial<Record<(typeof CHAINS)[number], T>> {
	return Object.fromEntries(some(CHAINS).map((chain) => [chain, value()]));
}
const caps = () =>
	Object.fromEntries(
		some([USDC, FINE] as const).map((token) => [
			spelled(token),
			{
				symbol: "T",
				// Sometimes the wrong ones, as a damaged token list would have them.
				decimals: random() < 0.3 ? pick([0, 18]) : DECIMALS[token],
				amount: amount(),
			},
		])
	);
const addresses = () => some([FRIEND, WALLET, USDC, STRANGER]).map(spelled);

/** Each kind of rule, as someone might write it by hand: odd spellings, empty groups and all. */
const RULES: { [Kind in keyof Policy]-?: () => Policy[Kind] } = {
	expiry: () =>
		pick([
			"2030-01-01",
			"2030-01-01T00:00:00Z",
			"2030-01-01T02:00:00+02:00",
			"2029-12-31T23:59:59.999Z",
			"2030-06-01",
			"2030-06-01 (or so)",
			"whenever",
		]),
	allowedChains: () => some(["base", "Base", "monad"]),
	maxSlippage: () => pick(["0", "0.5", "1", "1.5", "100"]),
	maxValue: () => perChain(amount),
	dailyValue: () => perChain(amount),
	maxFee: () => perChain(amount),
	maxToken: () => perChain(caps),
	dailyToken: () => perChain(caps),
	allowedRecipients: () => perChain(addresses),
	allowedDestinations: () => perChain(addresses),
};
const KINDS = Object.keys(RULES) as (keyof Policy)[];

const policyOf = (kinds: readonly (keyof Policy)[], base: Policy = {}): Policy =>
	kinds.reduce<Policy>((policy, kind) => ({ ...policy, [kind]: maybe(RULES[kind]()) }), base);
/** As it comes off the disk. */
const loaded = (policy: Policy) => policySchema.parse(JSON.parse(JSON.stringify(policy)));

function units(decimals: number): bigint {
	const exact = parseUnits(amount(), decimals);
	return exact + pick([0n, 0n, 1n, exact > 0n ? -1n : 0n]);
}

function transaction(): PolicyTransaction {
	const chain = pick(CHAINS);
	const config = SUPPORTED_CHAINS[chain];
	const { routerAddress, wrappedNativeAddress } = config;
	const token = pick([USDC, FINE] as const);
	const [coins, tokens] = [units(18), units(DECIMALS[token])];
	const person = pick([FRIEND, WALLET, STRANGER] as const);

	const swap = (isNative: boolean) => ({
		to: routerAddress,
		value: isNative ? coins : 0n,
		data: encodeSwapCalldata(
			{
				route: {
					token_in: isNative ? wrappedNativeAddress : token,
					token_out: FINE,
					amount_in: String(isNative ? coins : tokens),
					amount_out: "1000000",
					min_received: "0",
					destination: WALLET,
					swap_type: isNative ? 0 : 2,
				},
				swap_parameters: [],
			},
			config,
			pick([0n, 984_999n, 985_000n, 989_999n, 990_000n, 1_000_000n])
		),
	});
	const supply = () => ({
		to: AAVE_V3_POOL,
		data: encodeFunctionData({
			abi: POOL_ABI,
			functionName: "supply",
			args: [token, tokens, WALLET, 0],
		}),
	});
	const call = pick<() => { to: Address; value?: bigint; data?: Hex }>([
		() => ({ to: person, value: coins }),
		() => ({ to: token, data: encodeTransfer(person, tokens) }),
		() => ({ to: token, data: encodeApprove(routerAddress, tokens) }),
		() => swap(true),
		() => swap(false),
		() => ({ to: wrappedNativeAddress, value: coins, data: encodeDeposit() }),
		() => ({ to: wrappedNativeAddress, data: encodeWithdraw(coins) }),
		supply,
		// Whatever this is, it is not something FibX builds.
		() => ({ to: person, value: coins, data: "0x12345678" }),
	]);
	const ceiling = parseEther(pick([config.maxFee, amount()]));
	return {
		chain,
		from: WALLET,
		value: 0n,
		maxFeeWei: pick([undefined, 0n, ceiling, ceiling + 1n]),
		...call(),
	};
}

/**
 * The promise under every change a model makes unasked: after it, FibX refuses
 * all it refused before. Examples only cover the ways round it somebody thought
 * of, so this looks for others.
 */
it("never misses a change that lets a refused transaction through", () => {
	let refusals = 0;
	for (let i = 0; i < 1_500; i++) {
		const before = loaded(policyOf(KINDS));
		const after = loaded(policyOf(random() < 0.7 ? [pick(KINDS), pick(KINDS)] : KINDS, before));
		if (loosens(before, after)) continue;

		for (let j = 0; j < 12; j++) {
			const tx = transaction();
			const now = new Date(pick(["2029-12-31T23:59:59.999Z", "2030-01-01", "2030-03-01"]));
			const spent = pick([0n, 1n, parseEther("0.5"), parseEther("1")]);
			if (evaluate(tx, before, now, () => spent) === null) continue;
			refusals += 1;
			if (evaluate(tx, after, now, () => spent) !== null) continue;
			expect(
				{ before, after, tx, now, spent },
				"is allowed by a change called harmless"
			).toBeNull();
		}
	}
	// Enough of them to mean something.
	expect(refusals).toBeGreaterThan(1_000);
}, 30_000);
