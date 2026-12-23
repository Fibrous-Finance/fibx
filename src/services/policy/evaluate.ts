import { formatEther, formatUnits, parseEther, parseUnits, type Address } from "viem";
import { SUPPORTED_CHAINS, type ChainConfig } from "../chain/constants.js";
import { spendersOn } from "../chain/spenders.js";
import { describeMovement, outflow, type Asset, type Movement } from "./decode.js";
import type { Policy, PolicyTransaction, TokenCap } from "./types.js";

/** Why a transaction may not be signed. */
export interface Refusal {
	rule: string;
	message: string;
}

const refuse = (rule: string, message: string): Refusal => ({ rule, message });

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const listed = (list: readonly string[], address: string) => list.some((x) => same(x, address));

/**
 * What the last 24 hours moved of one asset, in base units, on top of the amount
 * that is about to go. Only asked where a limit needs it.
 */
export type SpentLookup = (asset: Asset, amount: bigint) => bigint;
const NOTHING_SPENT: SpentLookup = () => 0n;

/**
 * Decides whether one transaction may be signed, and returns null when it may.
 * Pure: no I/O, no clock of its own — `now` and what was already spent are
 * passed in.
 *
 * Every rule is optional and an absent rule permits, except those under
 * `builtIn`, which hold with no policy at all.
 */
export function evaluate(
	tx: PolicyTransaction,
	policy: Policy | null,
	now: Date,
	spent: SpentLookup = NOTHING_SPENT
): Refusal | null {
	const chain = SUPPORTED_CHAINS[tx.chain];
	const movement = describeMovement(tx, chain);
	return (
		builtIn(tx, movement, chain, policy) ??
		(policy &&
			(expiry(policy, now) ??
				envelope(tx, policy, chain) ??
				recipients(tx, movement, policy, chain) ??
				amounts(movement, policy, chain, spent)))
	);
}

/**
 * Refused with or without a policy, because no use of FibX needs them and each
 * is how a hostile RPC or API would take money under a `value` of zero.
 */
function builtIn(
	tx: PolicyTransaction,
	movement: Movement,
	chain: ChainConfig,
	policy: Policy | null
): Refusal | null {
	// FibX reads back everything it builds. What it cannot read is not its own,
	// and a token has more ways to give a stranger access than `approve`.
	if (movement.kind === "unknown") {
		return refuse(
			"unknown",
			"FibX cannot tell what this transaction does, so it is not signed."
		);
	}
	// Setting an allowance to zero is a revocation, welcome for any spender.
	if (
		movement.kind === "approve" &&
		movement.amount > 0n &&
		!listed(
			spendersOn(chain).map((s) => s.address),
			movement.spender
		)
	) {
		return refuse(
			"approval",
			`FibX only approves the Fibrous router and the Aave pool, and this approves ${movement.spender}.`
		);
	}
	// Only a transfer is meant to pay somebody else.
	if (movement.kind !== "send" && "to" in movement && !(tx.from && same(movement.to, tx.from))) {
		return refuse(
			"recipient",
			`This ${movement.kind} is for ${movement.to}, not for the wallet that signs it.`
		);
	}

	const ceiling = policy?.maxFee?.[chain.name] ?? chain.maxFee;
	if (tx.maxFeeWei !== undefined && tx.maxFeeWei > parseEther(ceiling)) {
		return refuse(
			"maxFee",
			`The network fee could reach ${formatEther(tx.maxFeeWei)} ${chain.nativeSymbol} on ${chain.name}, over the ${ceiling} limit. ` +
				`The RPC may be misreporting gas prices. If the fee is real, raise it with \`fibx policy set ${chain.name}.maxFee <amount>\`.`
		);
	}
	return null;
}

function expiry(policy: Policy, now: Date): Refusal | null {
	if (policy.expiry === undefined) return null;
	// A lapsed policy refuses rather than lapses: treating a forgotten expiry as
	// permission would silently remove every limit the user set.
	const expiresAt = new Date(policy.expiry);
	if (Number.isNaN(expiresAt.getTime())) {
		return refuse(
			"expiry",
			`Policy expiry "${policy.expiry}" is not a date FibX can read, so nothing is signed. Fix it with \`fibx policy set expiry <YYYY-MM-DD>\`.`
		);
	}
	if (now >= expiresAt) {
		return refuse(
			"expiry",
			`Policy expired on ${policy.expiry}. Extend it with \`fibx policy set expiry <YYYY-MM-DD>\`, or remove it with \`fibx policy clear expiry\`.`
		);
	}
	return null;
}

/** The rules that read only the transaction's envelope: chain, value and `to`. */
function envelope(tx: PolicyTransaction, policy: Policy, chain: ChainConfig): Refusal | null {
	// Case-insensitive, like the address lists below: the file is hand-editable,
	// and `["Base"]` failing with "does not allow base" reads as a bug.
	if (policy.allowedChains && !listed(policy.allowedChains, tx.chain)) {
		return refuse(
			"allowedChains",
			`Policy does not allow ${tx.chain}. Allowed: ${policy.allowedChains.join(", ")}.`
		);
	}

	const cap = policy.maxValue?.[chain.name];
	if (cap !== undefined && tx.value > parseEther(cap)) {
		return refuse(
			"maxValue",
			`Transaction exceeds the per-transaction cap on ${tx.chain}: ${formatEther(tx.value)} ${chain.nativeSymbol} attempted, ${cap} allowed.`
		);
	}

	const destinations = policy.allowedDestinations?.[chain.name];
	if (destinations && !(tx.to && listed(destinations, tx.to))) {
		return refuse(
			"allowedDestinations",
			`Policy does not allow sending a transaction to ${tx.to} on ${tx.chain}.`
		);
	}
	return null;
}

/**
 * Who may be paid. Unlike allowedDestinations, this reads the recipient out of
 * a token transfer. A transfer is all it has to look at: builtIn has refused a
 * swap or an Aave call for anyone but the wallet, and an approval of anyone but
 * FibX's own contracts.
 */
function recipients(
	tx: PolicyTransaction,
	movement: Movement,
	policy: Policy,
	chain: ChainConfig
): Refusal | null {
	const allowed = policy.allowedRecipients?.[chain.name];
	if (!allowed || movement.kind !== "send") return null;
	if (listed(allowed, movement.to) || (tx.from && same(movement.to, tx.from))) return null;
	return refuse(
		"allowedRecipients",
		`Policy does not allow ${movement.to} to receive funds on ${tx.chain}.`
	);
}

function amounts(
	movement: Movement,
	policy: Policy,
	chain: ChainConfig,
	spent: SpentLookup
): Refusal | null {
	if (movement.kind === "swap" && policy.maxSlippage !== undefined) {
		// One base unit of grace: the route API rounds its floor.
		const scale = 1_000_000n;
		const kept = scale * 100n - parseUnits(policy.maxSlippage, 6);
		if ((movement.minimumOut + 1n) * scale * 100n < movement.expectedOut * kept) {
			return refuse(
				"maxSlippage",
				`This swap would accept more than ${policy.maxSlippage}% slippage.`
			);
		}
	}

	// An allowance is money someone else can move later, so the per-transaction
	// cap covers it. The daily one counts only what actually left.
	const exposure = movement.kind === "approve" ? movement : outflow(movement);
	if (!exposure) return null;

	if (exposure.asset !== "native") {
		const cap = capFor(policy.maxToken?.[chain.name], exposure.asset);
		if (cap && exposure.amount > parseUnits(cap.amount, cap.decimals)) {
			return refuse(
				"maxToken",
				`Transaction exceeds the per-transaction cap on ${chain.name}: ${formatUnits(exposure.amount, cap.decimals)} ${cap.symbol} ${movement.kind === "approve" ? "approval" : "attempted"}, ${cap.amount} allowed.`
			);
		}
	}
	if (movement.kind === "approve") return null;

	const daily = dailyLimit(policy, chain, exposure.asset);
	if (!daily) return null;
	const before = spent(exposure.asset, exposure.amount);
	if (before + exposure.amount <= daily.limit) return null;
	const units = (n: bigint) => `${formatUnits(n, daily.decimals)} ${daily.symbol}`;
	return refuse(
		daily.rule,
		`Transaction exceeds the 24-hour limit on ${chain.name}: ${units(exposure.amount)} attempted, ` +
			`${units(before)} of ${units(daily.limit)} already used.`
	);
}

function capFor(caps: Record<string, TokenCap> | undefined, asset: Address): TokenCap | undefined {
	return Object.entries(caps ?? {}).find(([address]) => same(address, asset))?.[1];
}

function dailyLimit(policy: Policy, chain: ChainConfig, asset: Asset) {
	if (asset === "native") {
		const cap = policy.dailyValue?.[chain.name];
		return cap === undefined
			? null
			: {
					rule: "dailyValue",
					limit: parseEther(cap),
					decimals: 18,
					symbol: chain.nativeSymbol,
				};
	}
	const cap = capFor(policy.dailyToken?.[chain.name], asset);
	return cap
		? {
				rule: "dailyToken",
				limit: parseUnits(cap.amount, cap.decimals),
				decimals: cap.decimals,
				symbol: cap.symbol,
			}
		: null;
}
