import { appendFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { parseEther } from "viem";
import { FRIEND, resetMachine } from "../../testing/wallet.js";
import { activityPath, recordActivity } from "../activity/log.js";
import { readPolicyReport } from "./report.js";
import { savePolicy } from "./store.js";

const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

beforeEach(resetMachine);

const spend = (asset: string, amount: bigint, at = new Date()) =>
	recordActivity(
		{ chain: "base", kind: "send", asset, amount: amount.toString(), spends: true },
		at
	);

describe("what the last 24 hours used", () => {
	beforeEach(() =>
		savePolicy({
			maxValue: { base: "1" },
			dailyValue: { base: "1", monad: "10" },
			dailyToken: { base: { [USDC]: { symbol: "USDC", decimals: 6, amount: "500" } } },
			allowedRecipients: { base: [FRIEND] },
		})
	);

	it("stands beside the daily limits, in their own units, and nowhere else", () => {
		spend("native", parseEther("0.3"));
		spend("native", parseEther("9"), new Date(Date.now() - 25 * 60 * 60 * 1000));
		spend(USDC, 120_500_000n);

		expect(readPolicyReport()).toMatchObject({
			state: "active",
			lines: [
				{ rule: "base.maxValue", values: ["1"] },
				{ rule: "base.dailyValue", values: ["1"], used: "0.3" },
				{ rule: "base.dailyToken.USDC", values: ["500"], used: "120.5" },
				{ rule: "base.allowedRecipients", values: [FRIEND] },
				{ rule: "monad.dailyValue", values: ["10"], used: "0" },
			],
		});
		const report = readPolicyReport();
		const counted = report.state === "active" && report.lines.filter((l) => "used" in l);
		expect(counted).toHaveLength(3);
	});

	// The rules are still readable, and someone may be here to find out why
	// nothing is signed. "0 used" would be a lie.
	it("is left out when the record is damaged", () => {
		spend("native", 1n);
		appendFileSync(activityPath(), "oops\n");

		const report = readPolicyReport();

		expect(report.state).toBe("active");
		expect(JSON.stringify(report)).not.toContain('"used"');
	});
});
