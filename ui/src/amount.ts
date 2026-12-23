import type { Balances } from "./types.js";

/**
 * Amounts are decimal strings from the field to the server. Nothing here rounds
 * one or turns it into a float: what is typed is what is quoted and sent.
 */
const DECIMAL = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

/** Nothing typed yet, or nothing yet that is more than zero. Not a mistake to point out. */
export function isBlank(amount: string): boolean {
	return amount === "" || amount === "." || Number(amount) === 0;
}

/**
 * Why an amount cannot be used, or null when it can.
 *
 * `1,5` is one and a half in half the world and fifteen in the other, so it is
 * refused rather than read. A copy of the check in src/lib/validation.ts, which
 * would bring zod and viem into this document; amount.test.ts holds the two to
 * the same cases.
 */
export function amountProblem(amount: string): string | null {
	if (amount.includes(",")) {
		return "Amounts take a dot as the decimal point and no thousands separators — write 1.5, not 1,5.";
	}
	if (amount.includes("$")) {
		return "Amounts are in token units, not dollars — drop the $ (write 100, not $100).";
	}
	if (!DECIMAL.test(amount)) return "Amount must be a plain decimal number, like 1.5 or 100.";
	if (!(Number(amount) > 0)) return "Amount must be a positive number";
	return null;
}

/** Finer than any token divides. */
const PLACES = 36;

function units(decimal: string): bigint | null {
	if (!DECIMAL.test(decimal)) return null;
	const [whole, fraction = ""] = decimal.split(".");
	return BigInt(whole + fraction.slice(0, PLACES).padEnd(PLACES, "0"));
}

/** False when either side is not a number: an unreadable balance is not a shortfall. */
export function exceeds(amount: string, balance: string): boolean {
	const [wanted, held] = [units(amount), units(balance)];
	return wanted !== null && held !== null && wanted > held;
}

export function sameAmount(a: string, b: string): boolean {
	const value = units(a);
	return value !== null && value === units(b);
}

/**
 * What the wallet holds of a token. The map leaves out a token there is none of,
 * so with a map a missing one is zero; without one, nothing is known.
 */
export function held(balances: Balances | null, symbol: string): string | undefined {
	if (!balances) return undefined;
	const listed = Object.keys(balances).find((k) => k.toLowerCase() === symbol.toLowerCase());
	return listed === undefined ? "0" : balances[listed];
}

/** `balance` less `reserve`, never below zero. */
export function minus(balance: string, reserve: string): string {
	const [held, kept] = [units(balance), units(reserve)];
	if (held === null || kept === null) return balance;
	const digits = (held > kept ? held - kept : 0n).toString().padStart(PLACES + 1, "0");
	return `${digits.slice(0, -PLACES)}.${digits.slice(-PLACES)}`.replace(/\.?0+$/, "");
}
