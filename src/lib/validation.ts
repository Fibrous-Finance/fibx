import { isAddress, type Address } from "viem";
import { z } from "zod";
import { ErrorCode, FibxError } from "./errors.js";
import { plainText } from "./text.js";

const NOT_AN_ADDRESS = "Invalid EVM address";

/**
 * Mixed case is a checksum (EIP-55), so an address with one wrong character
 * fails it. An address in one case carries none. In capitals it goes on in lower
 * case, because viem takes those for a checksum that does not match.
 */
export const addressSchema = z
	.string()
	.regex(/^0x[a-fA-F0-9]{40}$/, NOT_AN_ADDRESS)
	.refine(
		(a) => isAddress(a) || a.slice(2) === a.slice(2).toUpperCase(),
		"This address does not match its checksum, so a character in it is wrong. Copy it again."
	)
	.transform((a) => (isAddress(a) ? a : a.toLowerCase()));

/**
 * A plain decimal in token units, with a dot as the decimal point.
 *
 * This used to strip `$` and `,` before parsing, so `1,5` — a decimal comma —
 * traded 15, and `$100 ETH` traded 100 ETH. Neither can be read back safely:
 * a comma is a decimal point in half the world and a thousands separator in the
 * other half, and a `$` suggests a dollar value FibX never converts. Both are
 * refused, with the spelling to use instead. So is anything else Number()
 * would accept but viem's parseUnits would not read the same way (`1e3`,
 * `0x10`, ` 1 `).
 */
const DECIMAL = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

function amountProblem(v: string): string | null {
	if (v.includes(",")) {
		return "Amounts take a dot as the decimal point and no thousands separators — write 1.5, not 1,5.";
	}
	if (v.includes("$")) {
		return "Amounts are in token units, not dollars — drop the $ (write 100, not $100).";
	}
	if (!DECIMAL.test(v)) return "Amount must be a plain decimal number, like 1.5 or 100.";
	if (!(Number(v) > 0)) return "Amount must be a positive number";
	return null;
}

export const amountSchema = z.string().superRefine((v, ctx) => {
	const message = amountProblem(v);
	if (message) ctx.addIssue({ code: "custom", message });
});

/**
 * The bound on slippage, defined once for every surface that takes one.
 *
 * Slippage is the floor on what a user receives: the swap derives the on-chain
 * `min_received` from it, and a "5" typed as "50" collapses that floor. This is
 * the outer wall, there for everybody. Inside it, the policy's `maxSlippage`
 * holds for those who set one, and the app's form stops at 5% (`ui/src/quote.ts`),
 * because a person typing into a box is a different risk from a caller asking for
 * a wide slippage on an illiquid pair.
 */
export const MIN_SLIPPAGE_PERCENT = 0.01;
export const MAX_SLIPPAGE_PERCENT = 50;

export const slippageSchema = z.number().min(MIN_SLIPPAGE_PERCENT).max(MAX_SLIPPAGE_PERCENT);

export function validateSlippage(slippage: number): number {
	const result = slippageSchema.safeParse(slippage);
	if (!result.success) {
		throw new FibxError(
			ErrorCode.VALIDATION_ERROR,
			`Slippage must be between ${MIN_SLIPPAGE_PERCENT} and ${MAX_SLIPPAGE_PERCENT} percent — it is the floor on what you receive, and the swap sends it on-chain.`
		);
	}
	return result.data;
}

/** `--slippage` and friends: "1,5" and "1abc" are refused, where parseFloat read both as 1. */
export function parsePercent(raw: string, name: string): number {
	if (!DECIMAL.test(raw)) {
		throw new FibxError(
			ErrorCode.VALIDATION_ERROR,
			`${name} must be a plain number of percent, like 0.5 — got "${raw}".`
		);
	}
	return Number(raw);
}

export function validateAddress(addr: string): Address {
	const result = addressSchema.safeParse(addr);
	if (!result.success) {
		const message = result.error.issues[0]?.message ?? NOT_AN_ADDRESS;
		throw new FibxError(
			ErrorCode.INVALID_ADDRESS,
			// With what it was, for whoever mixed up the order of the arguments.
			message === NOT_AN_ADDRESS ? `${message}: "${plainText(addr, 60)}"` : message
		);
	}
	return result.data as Address;
}

export function validateAmount(amount: string): string {
	const result = amountSchema.safeParse(amount);
	if (!result.success) {
		// zod 4's error.message is the issue list as JSON; the sentence is the issue's.
		throw new FibxError(
			ErrorCode.INVALID_AMOUNT,
			result.error.issues[0]?.message ?? "Invalid amount"
		);
	}
	return result.data;
}
