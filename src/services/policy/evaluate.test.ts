import { describe, expect, it } from "vitest";
import {
	encodeFunctionData,
	erc20Abi,
	getAddress,
	maxUint256,
	parseAbi,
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
import type { Asset } from "./decode.js";
import { evaluate } from "./evaluate.js";
import type { Policy, PolicyTransaction } from "./types.js";

const NOW = new Date("2026-12-23T12:00:00Z");
const { base, monad } = SUPPORTED_CHAINS;
const WETH = base.wrappedNativeAddress;
const USDC: Address = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const DAI: Address = "0x50c5725949a6f0c72e6c4a641f24049a917db0cb";
const STRANGER: Address = "0x1111111111111111111111111111111111111111";

const usdc = (amount: string) => parseUnits(amount, 6);
const upper = <T extends string>(hex: T) => `0x${hex.slice(2).toUpperCase()}` as T;

type Call = Pick<PolicyTransaction, "to" | "data"> & { value?: bigint };

/** The rule that refuses a transaction from the wallet, or null when none does. */
const refusedBy = (
	call: Call & Partial<PolicyTransaction>,
	policy: Policy | null = null,
	spent?: (asset: Asset) => bigint
) =>
	evaluate({ chain: "base", from: WALLET, value: 0n, ...call }, policy, NOW, spent)?.rule ?? null;

interface SwapTerms {
	amount?: bigint;
	/** Sells the native coin rather than USDC. */
	native?: boolean;
	pays?: Address;
	expected?: bigint;
	minimum?: bigint;
}

function swap({
	amount = usdc("100"),
	native = false,
	pays = WALLET,
	expected = 1_000_000n,
	minimum = expected,
}: SwapTerms = {}) {
	const token_in = native ? WETH : USDC;
	const data = encodeSwapCalldata(
		{
			route: {
				token_in,
				token_out: DAI,
				amount_in: amount.toString(),
				amount_out: expected.toString(),
				min_received: "0",
				destination: pays,
				swap_type: native ? 0 : 2,
			},
			swap_parameters: [
				{
					token_in,
					token_out: DAI,
					rate: "1000000",
					protocol_id: "5",
					pool_address: STRANGER,
					swap_type: 2,
					extra_data: "0x1234",
				},
			],
		},
		base,
		minimum
	);
	return { to: base.routerAddress, value: native ? amount : 0n, data };
}

const send = (value: bigint, to: Address = FRIEND) => ({ to, value });
const transfer = (amount: bigint, to: Address = FRIEND) => ({
	to: USDC,
	data: encodeTransfer(to, amount),
});
const approve = (amount: bigint, spender: Address = base.routerAddress) => ({
	to: USDC,
	data: encodeApprove(spender, amount),
});
const wrap = (value: bigint) => ({ to: WETH, value, data: encodeDeposit() });
const unwrap = (amount: bigint) => ({ to: WETH, data: encodeWithdraw(amount) });

const pool = (data: Hex) => ({ to: AAVE_V3_POOL, data });
const aave = {
	supply: (amount: bigint, who: Address = WALLET) =>
		pool(
			encodeFunctionData({
				abi: POOL_ABI,
				functionName: "supply",
				args: [USDC, amount, who, 0],
			})
		),
	repay: (amount: bigint, who: Address = WALLET) =>
		pool(
			encodeFunctionData({
				abi: POOL_ABI,
				functionName: "repay",
				args: [USDC, amount, 2n, who],
			})
		),
	withdraw: (amount: bigint, who: Address = WALLET) =>
		pool(
			encodeFunctionData({
				abi: POOL_ABI,
				functionName: "withdraw",
				args: [USDC, amount, who],
			})
		),
	borrow: (amount: bigint, who: Address = WALLET) =>
		pool(
			encodeFunctionData({
				abi: POOL_ABI,
				functionName: "borrow",
				args: [USDC, amount, 2n, 0, who],
			})
		),
};

const cap = (amount: string) => ({ base: { [USDC]: { symbol: "USDC", decimals: 6, amount } } });

/** Everything FibX builds, one of each. */
const EVERYTHING: [what: string, call: Call][] = [
	["a native transfer", send(1n)],
	["a token transfer", transfer(1n)],
	["an approval of the router", approve(1n)],
	["an approval of the Aave pool", approve(1n, AAVE_V3_POOL)],
	["a token swap", swap()],
	["a native swap", swap({ native: true, amount: 1n })],
	["a wrap", wrap(1n)],
	["an unwrap", unwrap(1n)],
	["a supply", aave.supply(1n)],
	["a repayment", aave.repay(1n)],
	["a withdrawal", aave.withdraw(1n)],
	["a borrow", aave.borrow(1n)],
];

const OTHER_APPROVALS = parseAbi([
	"function increaseAllowance(address spender, uint256 amount)",
	"function setApprovalForAll(address operator, bool approved)",
]);

/** Calls FibX never builds, so nothing vouches for what they do. */
const UNREADABLE: [what: string, call: Call][] = [
	["calldata nobody knows", { to: STRANGER, data: "0x12345678" }],
	// The other ways to let a stranger at a token.
	["an approval that carries ETH", { ...approve(maxUint256, STRANGER), value: 1n }],
	[
		"a raised allowance",
		{
			to: USDC,
			data: encodeFunctionData({
				abi: OTHER_APPROVALS,
				functionName: "increaseAllowance",
				args: [STRANGER, maxUint256],
			}),
		},
	],
	[
		"an approval of a whole collection",
		{
			to: USDC,
			data: encodeFunctionData({
				abi: OTHER_APPROVALS,
				functionName: "setApprovalForAll",
				args: [STRANGER, true],
			}),
		},
	],
	["less than a selector", { to: STRANGER, data: "0x12" }],
	[
		"a transferFrom",
		{
			to: USDC,
			data: encodeFunctionData({
				abi: erc20Abi,
				functionName: "transferFrom",
				args: [WALLET, STRANGER, 1n],
			}),
		},
	],
	["a token transfer cut short", { to: USDC, data: transfer(1n).data.slice(0, 80) as Hex }],
	["a token transfer that carries ETH", { ...transfer(1n), value: 1n }],
	["an unwrap that carries ETH", { ...unwrap(1n), value: 1n }],
	["a supply that carries ETH", { ...aave.supply(1n), value: 1n }],
	["a token swap that carries ETH", { ...swap(), value: 1n }],
	[
		"a native swap for more than it carries",
		{ ...swap({ native: true, amount: 9n }), value: 1n },
	],
	["another call to the router", { to: base.routerAddress, data: "0x5c975abb" }],
	["another call to the Aave pool", { to: AAVE_V3_POOL, data: transfer(1n).data }],
	["a contract creation", { to: undefined, data: "0x6000" }],
];

describe("without a policy", () => {
	it.each(EVERYTHING)("lets %s through", (_what, call) => {
		expect(refusedBy(call)).toBeNull();
		expect(refusedBy(call, {})).toBeNull();
	});

	// How a hostile endpoint takes a wallet's tokens under a value of zero.
	it.each<[string, Call]>([
		["for everything", approve(maxUint256, STRANGER)],
		["for one unit", approve(1n, STRANGER)],
		["with bytes behind it", { to: USDC, data: `${approve(1n, STRANGER).data}deadbeef` }],
		// viem looks selectors up as text, so this one read as unknown calldata.
		["in capitals", { to: upper(USDC), data: upper(approve(1n, STRANGER).data) }],
	])("still refuses to approve a stranger %s", (_how, call) => {
		expect(refusedBy(call)).toBe("approval");
	});

	it("lets any approval be taken back", () => {
		expect(refusedBy(approve(0n, STRANGER))).toBeNull();
	});

	// Aave is on Base alone. Elsewhere its address is a stranger's.
	it("approves the Aave pool on Base only", () => {
		expect(refusedBy(approve(1n, AAVE_V3_POOL))).toBeNull();
		expect(refusedBy({ ...approve(1n, AAVE_V3_POOL), chain: "monad" })).toBe("approval");
		// Nor is what looks like a supply one, there.
		expect(refusedBy({ ...aave.supply(1n), chain: "monad" })).toBe("unknown");
	});

	/** A borrow is the worst of them: the money goes out, and the debt with it stays. */
	it.each<[string, Call]>([
		["swap", swap({ pays: STRANGER })],
		["native swap", swap({ native: true, pays: STRANGER })],
		["supply", aave.supply(1n, STRANGER)],
		["repayment", aave.repay(1n, STRANGER)],
		["withdrawal", aave.withdraw(1n, STRANGER)],
		["borrow", aave.borrow(1n, STRANGER)],
	])("refuses a %s for somebody else", (_what, call) => {
		expect(refusedBy(call)).toBe("recipient");
		// Nor is it for the wallet when nobody says which wallet signs.
		expect(refusedBy({ ...call, from: undefined })).toBe("recipient");
	});

	it("knows the wallet in any letter case", () => {
		expect(refusedBy({ ...swap(), from: upper(WALLET) })).toBeNull();
	});
});

describe("the network fee", () => {
	const ceiling = parseEther(base.maxFee);

	it("has a ceiling without any policy", () => {
		expect(refusedBy({ ...send(0n), maxFeeWei: ceiling })).toBeNull();
		expect(refusedBy({ ...send(0n), maxFeeWei: ceiling + 1n })).toBe("maxFee");
	});

	it("is held to the policy's own limit instead, lower or higher", () => {
		const fee = { ...send(0n), maxFeeWei: ceiling };

		expect(refusedBy(fee, { maxFee: { base: "0.004" } })).toBe("maxFee");
		expect(
			refusedBy({ ...fee, maxFeeWei: 2n * ceiling }, { maxFee: { base: "0.01" } })
		).toBeNull();
		expect(refusedBy({ ...fee, maxFeeWei: 2n * ceiling }, { maxFee: { monad: "99" } })).toBe(
			"maxFee"
		);
	});

	// Over WalletConnect the wallet sets the fee and shows it.
	it("is not judged when nobody knows it", () => {
		expect(refusedBy(send(0n), { maxFee: { base: "0" } })).toBeNull();
	});
});

describe("maxValue", () => {
	const policy: Policy = { maxValue: { base: "0.05" } };
	const [limit, over] = [parseEther("0.05"), parseEther("0.05") + 1n];

	it.each<[string, (value: bigint) => Call]>([
		["a transfer", send],
		["a wrap", wrap],
		["a swap", (amount) => swap({ native: true, amount })],
	])("caps the coins %s carries, to the last unit", (_what, call) => {
		expect(refusedBy(call(limit), policy)).toBeNull();
		expect(refusedBy(call(over), policy)).toBe("maxValue");
	});

	it("says what was tried and what is allowed", () => {
		const tx: PolicyTransaction = { chain: "base", from: WALLET, ...send(parseEther("0.5")) };

		expect(evaluate(tx, policy, NOW)?.message).toMatch(/0\.5 ETH attempted, 0\.05 allowed/);
	});

	it("says nothing about another chain", () => {
		expect(refusedBy({ ...send(over), chain: "monad" }, policy)).toBeNull();
	});

	// The claim that it does has been in the docs twice.
	it("does not see tokens", () => {
		expect(refusedBy(transfer(maxUint256), policy)).toBeNull();
	});
});

describe("maxToken", () => {
	const policy: Policy = { maxToken: cap("100") };
	const [limit, over] = [usdc("100"), usdc("100") + 1n];

	const spending: [string, (amount: bigint) => Call][] = [
		["a transfer", transfer],
		// The contract may take it at any time afterwards.
		["an approval", approve],
		["a swap", (amount) => swap({ amount })],
		["a supply", aave.supply],
		["a repayment", aave.repay],
	];

	it.each(spending)("caps %s, to the last unit", (_what, call) => {
		expect(refusedBy(call(limit), policy)).toBeNull();
		expect(refusedBy(call(over), policy)).toBe("maxToken");
		expect(refusedBy(call(maxUint256), policy)).toBe("maxToken");
	});

	it.each(spending)("caps %s whatever its letter case and length", (_what, call) => {
		const { to, data } = call(over);
		const checksummed = getAddress(USDC);
		const other: Policy = { maxToken: { base: { [checksummed]: cap("100").base[USDC]! } } };

		expect(refusedBy({ to: upper(to!), data: upper(data!) }, policy)).toBe("maxToken");
		expect(refusedBy({ to, data }, other)).toBe("maxToken");
		// A contract ignores what follows its arguments, and so must this.
		expect(refusedBy({ to, data: `${data!}${"00".repeat(32)}` }, policy)).toBe("maxToken");
	});

	it("caps the wrapped coin when it is unwrapped", () => {
		const weth = { symbol: "WETH", decimals: 18, amount: "1" };
		const capped: Policy = { maxToken: { base: { [WETH]: weth } } };

		expect(refusedBy(unwrap(parseEther("1")), capped)).toBeNull();
		expect(refusedBy(unwrap(parseEther("1") + 1n), capped)).toBe("maxToken");
	});

	it("leaves alone what brings the token in, and other tokens", () => {
		expect(refusedBy(aave.withdraw(maxUint256), policy)).toBeNull();
		expect(refusedBy(aave.borrow(over), policy)).toBeNull();
		expect(refusedBy({ ...transfer(over), to: DAI }, policy)).toBeNull();
		expect(refusedBy({ ...transfer(over), chain: "monad" }, policy)).toBeNull();
	});
});

describe("the 24-hour limits", () => {
	const coins: Policy = { dailyValue: { base: "1" } };
	const tokens: Policy = { dailyToken: cap("100") };
	const [coin, dollar] = [parseEther("1"), usdc("100")];

	it.each<[string, Policy, (amount: bigint) => Call, bigint]>([
		["a transfer of coins", coins, send, coin],
		["a swap of coins", coins, (amount) => swap({ native: true, amount }), coin],
		// Without it, what is over the limit leaves as WETH.
		["a wrap", coins, wrap, coin],
		["a token transfer", tokens, transfer, dollar],
		["a token swap", tokens, (amount) => swap({ amount }), dollar],
		["a supply", tokens, aave.supply, dollar],
		["a repayment", tokens, aave.repay, dollar],
	])("count %s on top of what already left", (_what, policy, call, limit) => {
		const used = (amount: bigint) => () => amount;

		expect(refusedBy(call(limit), policy)).toBeNull();
		expect(refusedBy(call(limit + 1n), policy)).toMatch(/^daily/);
		expect(refusedBy(call(1n), policy, used(limit - 1n))).toBeNull();
		expect(refusedBy(call(1n), policy, used(limit))).toMatch(/^daily/);
	});

	it("count an unwrap against a limit on the wrapped coin", () => {
		const weth = { symbol: "WETH", decimals: 18, amount: "1" };

		expect(refusedBy(unwrap(coin), { dailyToken: { base: { [WETH]: weth } } })).toBeNull();
		expect(refusedBy(unwrap(coin + 1n), { dailyToken: { base: { [WETH]: weth } } })).toBe(
			"dailyToken"
		);
	});

	// What it lets a contract take is counted when the contract takes it.
	it("do not count an approval", () => {
		expect(refusedBy(approve(maxUint256), tokens, () => dollar)).toBeNull();
	});

	it("say how much is left", () => {
		const tx: PolicyTransaction = { chain: "base", from: WALLET, ...send(parseEther("0.5")) };

		expect(evaluate(tx, coins, NOW, () => parseEther("0.7"))?.message).toMatch(
			/0\.5 ETH attempted, 0\.7 ETH of 1 ETH already used/
		);
	});
});

describe("allowedRecipients", () => {
	const policy: Policy = { allowedRecipients: { base: [FRIEND.toLowerCase()] } };

	it("lets the listed and the wallet itself be paid, in coins and tokens", () => {
		for (const to of [FRIEND, WALLET]) {
			expect(refusedBy(send(1n, to), policy)).toBeNull();
			expect(refusedBy(send(1n, upper(to)), policy)).toBeNull();
			expect(refusedBy(transfer(1n, to), policy)).toBeNull();
		}
	});

	// Its recipient is in the calldata, where allowedDestinations does not look.
	it("refuses a stranger, in coins and tokens", () => {
		expect(refusedBy(send(1n, STRANGER), policy)).toBe("allowedRecipients");
		expect(refusedBy(transfer(1n, STRANGER), policy)).toBe("allowedRecipients");
		const upperCase = { to: USDC, data: upper(transfer(1n, STRANGER).data) };
		expect(refusedBy(upperCase, policy)).toBe("allowedRecipients");
	});

	it("allows nobody but the wallet with an empty list", () => {
		const nobody: Policy = { allowedRecipients: { base: [] } };

		expect(refusedBy(send(1n), nobody)).toBe("allowedRecipients");
		expect(refusedBy(send(1n, WALLET), nobody)).toBeNull();
	});

	it("does not get in the way of what comes back to the wallet", () => {
		for (const [, call] of EVERYTHING.slice(2)) expect(refusedBy(call, policy)).toBeNull();
	});
});

describe("allowedDestinations", () => {
	const policy: Policy = { allowedDestinations: { base: [getAddress(USDC)] } };

	it("reads where a transaction goes, in any letter case", () => {
		expect(refusedBy(transfer(1n), policy)).toBeNull();
		expect(refusedBy({ ...transfer(1n), to: upper(USDC) }, policy)).toBeNull();
		expect(refusedBy(swap(), policy)).toBe("allowedDestinations");
		expect(refusedBy(send(1n), policy)).toBe("allowedDestinations");
	});

	it("does not limit who receives a token", () => {
		expect(refusedBy(transfer(1n, STRANGER), policy)).toBeNull();
	});
});

describe("maxSlippage", () => {
	const at = (minimum: bigint, expected = 1_000_000n) => swap({ expected, minimum });

	it("is measured from the output the route expects", () => {
		const policy: Policy = { maxSlippage: "1" };

		expect(refusedBy(at(990_000n), policy)).toBeNull();
		expect(refusedBy(at(989_000n), policy)).toBe("maxSlippage");
		expect(refusedBy(at(0n), policy)).toBe("maxSlippage");
		// Nor is a native swap exempt.
		expect(refusedBy(swap({ native: true, minimum: 0n }), policy)).toBe("maxSlippage");
	});

	// The API rounds its floor, and a cap equal to the slippage must let it by.
	it("forgives one base unit of rounding and not two", () => {
		const policy: Policy = { maxSlippage: "0.5" };

		// 1,786,442 less 0.5% is 1,777,509.79.
		expect(refusedBy(at(1_777_509n, 1_786_442n), policy)).toBeNull();
		expect(refusedBy(at(1_777_508n, 1_786_442n), policy)).toBe("maxSlippage");
	});

	it("can forbid any slippage, or allow all of it", () => {
		expect(refusedBy(at(1_000_000n), { maxSlippage: "0" })).toBeNull();
		expect(refusedBy(at(999_000n), { maxSlippage: "0" })).toBe("maxSlippage");
		expect(refusedBy(at(0n), { maxSlippage: "100" })).toBeNull();
	});
});

/**
 * FibX can read everything it builds, so this is somebody else's. Judged by the
 * rules it happens to break, most of it would pass with no policy or a short one.
 */
describe("a transaction FibX cannot read", () => {
	it.each(UNREADABLE)("is never signed: %s", (_what, call) => {
		expect(refusedBy(call)).toBe("unknown");
		expect(refusedBy(call, { maxValue: { base: "1" } })).toBe("unknown");
		expect(refusedBy(call, { allowedDestinations: { base: [call.to ?? ""] } })).toBe("unknown");
	});
});

describe("allowedChains", () => {
	it("is where anything may be signed at all", () => {
		const policy: Policy = { allowedChains: ["base"] };

		expect(refusedBy(send(0n), policy)).toBeNull();
		expect(refusedBy({ ...send(0n), chain: "monad" }, policy)).toBe("allowedChains");
		expect(refusedBy(send(0n), { allowedChains: [] })).toBe("allowedChains");
	});

	// `["Base"]` was refused with "Policy does not allow base. Allowed: Base."
	it("is matched in any letter case, like the addresses in the same file", () => {
		expect(refusedBy(send(0n), { allowedChains: ["BASE"] })).toBeNull();
	});
});

describe("expiry", () => {
	const at = (now: string, expiry: string) =>
		evaluate({ chain: "base", from: WALLET, ...send(0n) }, { expiry }, new Date(now))?.rule ??
		null;

	/**
	 * A bare date is the start of that day in UTC. Rolling it on to the end of
	 * the day would extend every expiry already on disk by a day.
	 */
	it("stops everything from the first moment of its day", () => {
		expect(at("2026-12-30T23:59:59.999Z", "2026-12-31")).toBeNull();
		expect(at("2026-12-31T00:00:00.000Z", "2026-12-31")).toBe("expiry");
	});

	it("is a moment, whatever time zone it is written in", () => {
		expect(at("2026-12-30T21:59:59Z", "2026-12-31T00:00:00+02:00")).toBeNull();
		expect(at("2026-12-30T22:00:00Z", "2026-12-31T00:00:00+02:00")).toBe("expiry");
	});

	it("stops everything when nobody can read it", () => {
		expect(at("2026-12-30T00:00:00Z", "whenever")).toBe("expiry");
	});

	// A lapsed policy makes every other rule moot, so its refusal comes first.
	it("is what a refusal names when another rule is broken too", () => {
		const policy: Policy = { expiry: "2026-01-01", allowedChains: ["monad"] };

		expect(refusedBy(send(1n), policy)).toBe("expiry");
	});
});

describe("on every chain", () => {
	// The routers are not the same contract, and the ABI differs with them.
	it("a swap is read with that chain's router", () => {
		const data = encodeSwapCalldata(
			{
				route: {
					token_in: USDC,
					token_out: DAI,
					amount_in: "101",
					amount_out: "1",
					min_received: "1",
					destination: WALLET,
					swap_type: 2,
				},
				swap_parameters: [],
			},
			monad,
			1n
		);
		const capped: Policy = {
			maxToken: { monad: { [USDC]: { symbol: "USDC", decimals: 0, amount: "100" } } },
		};

		expect(refusedBy({ chain: "monad", to: monad.routerAddress, data }, capped)).toBe(
			"maxToken"
		);
	});
});
