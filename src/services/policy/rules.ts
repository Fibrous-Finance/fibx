import { formatUnits, parseUnits, type Address } from "viem";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { addressSchema } from "../../lib/validation.js";
import { CHAIN_NAMES, isChainName, SUPPORTED_CHAINS, type ChainName } from "../chain/constants.js";
import { findToken } from "../fibrous/tokens.js";
import { DECIMAL_AMOUNT, type Policy, type TokenCap } from "./types.js";

/** The grammar `fibx policy set` and the MCP tools share, for help texts and errors. */
export const RULE_HELP =
	"expiry, allowedChains, maxSlippage, <chain>.maxValue, <chain>.dailyValue, <chain>.maxFee, " +
	"<chain>.maxToken.<token>, <chain>.dailyToken.<token>, <chain>.allowedRecipients or " +
	"<chain>.allowedDestinations";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

const AMOUNT_RULES = ["maxValue", "dailyValue", "maxFee"] as const;
const LIST_RULES = ["allowedRecipients", "allowedDestinations"] as const;
const TOKEN_RULES = ["maxToken", "dailyToken"] as const;

type Rule =
	| { kind: "expiry" | "allowedChains" | "maxSlippage" }
	| { kind: (typeof AMOUNT_RULES)[number] | (typeof LIST_RULES)[number]; chain: ChainName }
	| { kind: (typeof TOKEN_RULES)[number]; chain: ChainName; token: string };

function invalid(message: string): FibxError {
	return new FibxError(ErrorCode.VALIDATION_ERROR, message);
}

function chainOf(name: string): ChainName {
	if (!isChainName(name)) {
		throw invalid(`Unknown chain: ${name}. Known: ${CHAIN_NAMES.join(", ")}.`);
	}
	return name;
}

const isOneOf = <T extends string>(list: readonly T[], value: string | undefined): value is T =>
	(list as readonly (string | undefined)[]).includes(value);

/** Reads a rule's name, e.g. `base.maxToken.USDC`. Throws on one FibX does not have. */
export function parseRule(rule: string): Rule {
	if (rule === "expiry" || rule === "allowedChains" || rule === "maxSlippage") {
		return { kind: rule };
	}
	const [chain = "", kind, ...rest] = rule.split(".");
	// A symbol can have a dot of its own: BTC.b.
	const token = rest.join(".");
	if (chain !== "") {
		if (rest.length === 0 && (isOneOf(AMOUNT_RULES, kind) || isOneOf(LIST_RULES, kind))) {
			return { kind, chain: chainOf(chain) };
		}
		if (isOneOf(TOKEN_RULES, kind)) {
			if (!token) throw invalid(`${kind} needs a token, e.g. ${chain}.${kind}.USDC.`);
			return { kind, chain: chainOf(chain), token };
		}
	}
	throw invalid(`Unknown rule: ${rule}. Rules: ${RULE_HELP}.`);
}

/** A token as a rule stores it, resolved by the caller: the policy itself makes no requests. */
export interface TokenRef {
	address: string;
	symbol: string;
	decimals: number;
}

/**
 * Splits a comma-separated value, and refuses an empty result.
 *
 * An empty list is not an absent rule — it is a rule that forbids everything.
 * It fails closed, so nothing unsafe follows, but nobody types
 * `fibx policy set allowedChains ""` meaning "block every chain": they mean to
 * remove the rule, and saying so is more useful than storing what they asked
 * for and letting them discover it at the next transaction.
 */
function parseList(rule: string, value: string): string[] {
	const items = value
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);
	if (items.length === 0) {
		throw invalid(
			`An empty list would block everything. To remove the rule instead, clear ${rule}.`
		);
	}
	return items;
}

/**
 * Date itself is far more forgiving: it reads "1 Jan 2030 (or so)", and
 * February 30 as March 2.
 */
function parseDate(value: string): number | null {
	const time = ISO_DATE.test(value) ? Date.parse(value) : Number.NaN;
	if (Number.isNaN(time)) return null;
	const day = value.slice(0, 10);
	return new Date(day).toISOString().startsWith(day) ? time : null;
}

function parseCap(value: string, decimals: number, example: string): string {
	if (!DECIMAL_AMOUNT.test(value)) {
		throw invalid(`"${value}" is not a number. Give an amount, e.g. ${example}.`);
	}
	if ((value.split(".")[1] ?? "").length > decimals) {
		throw invalid(`${value} has more than ${decimals} decimal places.`);
	}
	return value;
}

/**
 * Applies one rule to a policy and returns the result. Pure, and validating —
 * storing a value the evaluator will not honour is worse than storing nothing,
 * because the user believes they have a limit they do not have.
 *
 * `token` is the resolved token of a maxToken or dailyToken rule.
 */
export function applyRule(policy: Policy, rule: string, value: string, token?: TokenRef): Policy {
	const parsed = parseRule(rule);
	switch (parsed.kind) {
		case "expiry": {
			const expiresAt = parseDate(value);
			if (expiresAt === null) throw invalid(`"${value}" is not a date. Use YYYY-MM-DD.`);
			if (expiresAt <= Date.now()) {
				throw invalid(`${value} is in the past, and an expired policy refuses everything.`);
			}
			return { ...policy, expiry: value };
		}
		case "allowedChains":
			return { ...policy, allowedChains: parseList(rule, value).map(chainOf) };
		case "maxSlippage": {
			const cap = parseCap(value, 6, "1");
			if (Number(cap) > 100) throw invalid("Slippage is a percentage, at most 100.");
			return { ...policy, maxSlippage: cap };
		}
		case "maxValue":
		case "dailyValue":
		case "maxFee":
			return {
				...policy,
				[parsed.kind]: {
					...policy[parsed.kind],
					[parsed.chain]: parseCap(value, 18, "0.05"),
				},
			};
		case "allowedRecipients":
		case "allowedDestinations": {
			const addresses = parseList(rule, value);
			for (const address of addresses) {
				if (!addressSchema.safeParse(address).success) {
					throw invalid(`"${address}" is not an address.`);
				}
			}
			return {
				...policy,
				[parsed.kind]: { ...policy[parsed.kind], [parsed.chain]: addresses },
			};
		}
		case "maxToken":
		case "dailyToken": {
			if (!token) throw new Error(`${rule} was applied without its resolved token`);
			const native = SUPPORTED_CHAINS[parsed.chain];
			if (token.address.toLowerCase() === native.nativeTokenAddress.toLowerCase()) {
				const instead = parsed.kind === "maxToken" ? "maxValue" : "dailyValue";
				throw invalid(
					`${token.symbol} is ${parsed.chain}'s own coin. Use ${parsed.chain}.${instead}.`
				);
			}
			// Replaced whatever its letter case: the evaluator stops at the first
			// entry for a token, so one written by hand would shadow the new one.
			const caps = Object.entries(policy[parsed.kind]?.[parsed.chain] ?? {});
			const address = token.address.toLowerCase();
			const previous = caps.find(([key]) => key.toLowerCase() === address);
			// A token's decimals never change. If the list now has others, the list
			// is wrong, and a lower number could come out as a higher cap.
			const decimals = previous?.[1].decimals ?? token.decimals;
			const cap: TokenCap = {
				symbol: token.symbol,
				decimals,
				amount: parseCap(value, decimals, "100"),
			};
			return {
				...policy,
				[parsed.kind]: {
					...policy[parsed.kind],
					[parsed.chain]: Object.fromEntries([
						...caps.filter((entry) => entry !== previous),
						[address, cap],
					]),
				},
			};
		}
	}
}

/**
 * Removes one rule from a policy, and any group it leaves empty, so that `show`
 * does not report a policy where the evaluator sees none.
 *
 * Returns null when the rule is not set. That is not a mistake — a script
 * clearing a rule defensively must be able to no-op — while a rule name FibX
 * does not have throws, as it does in applyRule.
 */
export function removeRule(policy: Policy, rule: string): Policy | null {
	const parsed = parseRule(rule);
	if (!("chain" in parsed)) {
		return policy[parsed.kind] === undefined ? null : without(policy, parsed.kind);
	}

	const group = policy[parsed.kind];
	const entry = group?.[parsed.chain];
	if (!group || entry === undefined) return null;

	if ("token" in parsed) {
		const caps = entry as Record<string, TokenCap>;
		// The way a rule finds its token when it is set, so that every spelling
		// that sets one removes it: USDT0 for USD₮0, or the address.
		const token = findToken(
			Object.entries(caps).map(([address, { symbol }]) => ({
				address: address as Address,
				symbol,
			})),
			parsed.token
		);
		if (!token) return null;
		const rest = without(caps, token.address);
		if (Object.keys(rest).length > 0) {
			return { ...policy, [parsed.kind]: { ...group, [parsed.chain]: rest } };
		}
	}

	const rest = without(group, parsed.chain);
	return Object.keys(rest).length > 0
		? { ...policy, [parsed.kind]: rest }
		: without(policy, parsed.kind);
}

function without<T extends object, K extends keyof T>(object: T, key: K): Omit<T, K> {
	const { [key]: _removed, ...rest } = object;
	return rest;
}

/** True when a policy restricts nothing, same as if it were absent. */
export function isEmptyPolicy(policy: Policy): boolean {
	return describeRules(policy).length === 0;
}

export interface RuleLine {
	/** As `fibx policy set` spells it. */
	rule: string;
	values: string[];
	/** What the last 24 hours took of a daily limit, in the same units. */
	used?: string;
}

/** What the last 24 hours moved of "native" or a token address, in base units. */
type Spent = (chain: ChainName, asset: string) => bigint;

/** Every rule that is set, in the form that sets it. */
export function describeRules(policy: Policy, spent?: Spent): RuleLine[] {
	const lines: RuleLine[] = [];
	const used = (kind: string, chain: ChainName, asset: string, decimals: number) =>
		spent && (kind === "dailyValue" || kind === "dailyToken")
			? { used: formatUnits(spent(chain, asset), decimals) }
			: {};
	const { expiry, allowedChains, maxSlippage } = policy;
	if (expiry !== undefined) lines.push({ rule: "expiry", values: [expiry] });
	if (allowedChains) lines.push({ rule: "allowedChains", values: allowedChains });
	if (maxSlippage !== undefined) lines.push({ rule: "maxSlippage", values: [maxSlippage] });
	for (const chain of CHAIN_NAMES) {
		for (const kind of AMOUNT_RULES) {
			const value = policy[kind]?.[chain];
			if (value === undefined) continue;
			lines.push({
				rule: `${chain}.${kind}`,
				values: [value],
				...used(kind, chain, "native", 18),
			});
		}
		for (const kind of TOKEN_RULES) {
			for (const [address, cap] of Object.entries(policy[kind]?.[chain] ?? {})) {
				lines.push({
					rule: `${chain}.${kind}.${cap.symbol}`,
					values: [cap.amount],
					...used(kind, chain, address, cap.decimals),
				});
			}
		}
		for (const kind of LIST_RULES) {
			const list = policy[kind]?.[chain];
			if (list) lines.push({ rule: `${chain}.${kind}`, values: list });
		}
	}
	return lines;
}

/**
 * True when `next` would sign something `current` refuses.
 *
 * What an agent may do on its own hangs on this: it can always tighten the
 * policy that bounds it, and never loosen it. Errs towards true — an expiry
 * nobody can parse, or a rule compared across different decimals, needs a person.
 */
export function loosens(current: Policy, next: Policy): boolean {
	if (current.expiry !== undefined) {
		const [before, after] = [current.expiry, next.expiry].map((d) =>
			d === undefined ? Number.NaN : new Date(d).getTime()
		);
		if (!(after! <= before!)) return true;
	}
	if (widens(current.allowedChains, next.allowedChains)) return true;
	if (raises(current.maxSlippage, next.maxSlippage)) return true;

	return CHAIN_NAMES.some((chain) => {
		const builtInFee = SUPPORTED_CHAINS[chain].maxFee;
		return (
			raises(current.maxValue?.[chain], next.maxValue?.[chain]) ||
			raises(current.dailyValue?.[chain], next.dailyValue?.[chain]) ||
			// Absent means the built-in ceiling, not no ceiling.
			raises(current.maxFee?.[chain] ?? builtInFee, next.maxFee?.[chain] ?? builtInFee) ||
			widens(current.allowedRecipients?.[chain], next.allowedRecipients?.[chain]) ||
			widens(current.allowedDestinations?.[chain], next.allowedDestinations?.[chain]) ||
			TOKEN_RULES.some((kind) => raisesToken(current[kind]?.[chain], next[kind]?.[chain]))
		);
	});
}

function raises(current: string | undefined, next: string | undefined, decimals = 18): boolean {
	if (current === undefined) return false;
	if (next === undefined) return true;
	return parseUnits(next, decimals) > parseUnits(current, decimals);
}

function widens(current: string[] | undefined, next: string[] | undefined): boolean {
	if (current === undefined) return false;
	if (next === undefined) return true;
	const allowed = current.map((item) => item.toLowerCase());
	return next.some((item) => !allowed.includes(item.toLowerCase()));
}

function raisesToken(
	current: Record<string, TokenCap> = {},
	next: Record<string, TokenCap> = {}
): boolean {
	const byAddress = Object.entries(next).map(([a, cap]) => [a.toLowerCase(), cap] as const);
	return Object.entries(current).some(([address, cap]) => {
		const after = byAddress.find(([a]) => a === address.toLowerCase())?.[1];
		return (
			!after ||
			after.decimals !== cap.decimals ||
			raises(cap.amount, after.amount, cap.decimals)
		);
	});
}
