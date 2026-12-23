import { chmodSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { beforeEach, describe, expect, it } from "vitest";
import { paths } from "../../lib/config.js";
import { ErrorCode } from "../../lib/errors.js";
import { withFileLock } from "../../lib/files.js";
import { FRIEND, resetMachine } from "../../testing/wallet.js";
import { clearPolicy, loadPolicy, policyPath, savePolicy, updatePolicy } from "./store.js";

const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const USDC_CHECKSUMMED = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const ETH = "0x0000000000000000000000000000000000000000";
const CAP = { symbol: "USDC", decimals: 6, amount: "100" };

/** Root may read and write everything, and Windows keeps no such modes. */
const modesDoNotBind = process.platform === "win32" || process.getuid?.() === 0;

beforeEach(resetMachine);

function writeByHand(content: unknown): void {
	mkdirSync(paths.config, { recursive: true });
	const text = typeof content === "string" ? content : JSON.stringify(content);
	writeFileSync(policyPath(), text);
}

describe("loadPolicy", () => {
	it("finds none on a fresh machine", () => {
		expect(loadPolicy()).toBeNull();
	});

	it("reads back what was saved", () => {
		const policy = {
			expiry: "2090-12-31",
			maxValue: { base: "0.05", monad: "10" },
			dailyToken: { base: { [USDC]: CAP } },
			allowedRecipients: { base: [FRIEND] },
		};

		savePolicy(policy);

		expect(loadPolicy()).toEqual(policy);
	});

	// zod 4 makes a record over an enum exhaustive, which would refuse the
	// single-chain policy the docs tell people to write.
	it("takes a rule for one chain and none for the others", () => {
		writeByHand({ maxValue: { base: "0.05" } });

		expect(loadPolicy()).toEqual({ maxValue: { base: "0.05" } });
	});
});

/**
 * Absent permits everything and unreadable refuses everything, so each of these
 * read as absent would lift a limit its owner believes in.
 */
describe("a policy that cannot be trusted is unreadable, not absent", () => {
	it.each<[string, unknown]>([
		["half an edit", '{ "maxValue": '],
		["an empty file", ""],
		["null", null],
		["a list", []],
		["a rule in the wrong shape", { maxValue: "0.05" }],
		// Each of these used to parse, and to limit nothing.
		["a rule nobody has heard of", { maxvalue: { base: "0.05" } }],
		["a chain in capitals", { maxValue: { Base: "0.05" } }],
		["a chain FibX does not have", { allowedDestinations: { solana: [FRIEND] } }],
		["an amount as a number", { maxValue: { base: 0.05 } }],
		["an amount in words", { dailyValue: { base: "a little" } }],
		["a negative amount", { maxFee: { base: "-1" } }],
		["a token by its symbol", { maxToken: { base: { USDC: CAP } } }],
		[
			"a cap without decimals",
			{ maxToken: { base: { [USDC]: { symbol: "USDC", amount: "1" } } } },
		],
		// No transaction moves "the ETH token", so this caps nothing.
		["a token cap on the chain's own coin", { dailyToken: { base: { [ETH]: CAP } } }],
		// Only the first would count, and it may be the higher one.
		[
			"two caps on one token",
			{ maxToken: { base: { [USDC]: CAP, [USDC_CHECKSUMMED]: { ...CAP, amount: "5" } } } },
		],
	])("%s", (_what, content) => {
		writeByHand(content);

		expect(loadPolicy()).toBe("unreadable");
	});

	it("a directory in its place", () => {
		mkdirSync(policyPath(), { recursive: true });

		expect(loadPolicy()).toBe("unreadable");
	});

	it.skipIf(modesDoNotBind)("a file FibX may not read", () => {
		savePolicy({});
		chmodSync(policyPath(), 0o000);

		expect(loadPolicy()).toBe("unreadable");
	});

	// The dotfiles volume is not mounted. There was a policy, and there is one.
	it("a link to a file that is not there", () => {
		mkdirSync(paths.config, { recursive: true });
		symlinkSync(join(paths.config, "elsewhere", "policy.json"), policyPath());

		expect(loadPolicy()).toBe("unreadable");
	});
});

describe("savePolicy", () => {
	// It describes what this machine will sign for.
	it("keeps the file private, also when it was not before", () => {
		writeByHand({});
		chmodSync(policyPath(), 0o644);

		savePolicy({ allowedChains: ["base"] });

		expect(statSync(policyPath()).mode & 0o777).toBe(0o600);
	});

	it("does not write what it could not read back", () => {
		savePolicy({ maxValue: { base: "1" } });

		expect(() => savePolicy({ maxValue: { base: "lots" } })).toThrow();

		expect(loadPolicy()).toEqual({ maxValue: { base: "1" } });
	});
});

describe("updatePolicy", () => {
	// Whatever is in there, writing over it would lose it.
	it("does not touch a file it cannot read, and names it", async () => {
		writeByHand("{ half an edit");

		await expect(updatePolicy(() => ({}))).rejects.toMatchObject({
			code: ErrorCode.POLICY_BLOCKED,
			message: expect.stringContaining(policyPath()),
		});

		expect(readFileSync(policyPath(), "utf-8")).toBe("{ half an edit");
	});

	it("leaves the file as it is when there is nothing to change", async () => {
		writeByHand('{  "maxSlippage": "1"  }');

		await expect(updatePolicy(() => null)).resolves.toBeNull();

		expect(readFileSync(policyPath(), "utf-8")).toBe('{  "maxSlippage": "1"  }');
	});

	// The CLI and the app each used to write back a copy without the other's rule.
	it("waits for whoever is changing it, and builds on that", async () => {
		const [change] = await withFileLock(policyPath(), async () => {
			const waiting = updatePolicy((policy) => ({ ...policy, maxSlippage: "1" }));
			await sleep(50);
			savePolicy({ expiry: "2090-01-01" });
			// In a list, or returning it would wait for it, and it waits for this.
			return [waiting];
		});
		await change;

		expect(loadPolicy()).toEqual({ expiry: "2090-01-01", maxSlippage: "1" });
	});
});

describe("clearPolicy", () => {
	it("removes it, damaged or not, and does not mind when there is none", () => {
		savePolicy({ maxSlippage: "1" });
		clearPolicy();
		expect(loadPolicy()).toBeNull();

		writeByHand("{ not json");
		clearPolicy();
		expect(loadPolicy()).toBeNull();

		expect(() => clearPolicy()).not.toThrow();
	});

	/**
	 * It used to swallow this and report the policy as removed, while it was
	 * still on disk and still enforced.
	 */
	it.skipIf(modesDoNotBind)("says so when it could not be removed", () => {
		savePolicy({ maxSlippage: "1" });
		// Removing a file takes a writable directory.
		chmodSync(paths.config, 0o500);
		try {
			expect(() => clearPolicy()).toThrow(/EACCES|EPERM/);
			expect(loadPolicy()).toEqual({ maxSlippage: "1" });
		} finally {
			chmodSync(paths.config, 0o700);
		}
	});
});
