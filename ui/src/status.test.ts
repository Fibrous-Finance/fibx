import { describe, expect, it } from "vitest";
import { describeSession, parseToolJson, shortAddress } from "./status.js";

describe("parseToolJson", () => {
	it("decodes the text block", () => {
		const content = [{ type: "image" }, { type: "text", text: '{"ok":true}' }];
		expect(parseToolJson({ content })).toEqual({ ok: true });
	});

	it("throws where there is none, or it is not JSON", () => {
		expect(() => parseToolJson({ content: [] })).toThrow(/no text/i);
		expect(() => parseToolJson({ content: [{ type: "text", text: "nope" }] })).toThrow();
	});
});

describe("shortAddress", () => {
	it("keeps the first six and last four characters", () => {
		expect(shortAddress("0x036395BBb9a85B8E285a1323e46650738d543d44")).toBe("0x0363…3d44");
	});
});

describe("describeSession", () => {
	it("knows who approves, and what is left to limit the signing", () => {
		const of = (kind: Parameters<typeof describeSession>[0]) => {
			const { approvesPerTransaction, policyIsOnlyBound } = describeSession(kind);
			return { approvesPerTransaction, policyIsOnlyBound };
		};
		expect(of("walletconnect")).toEqual({
			approvesPerTransaction: true,
			policyIsOnlyBound: false,
		});
		expect(of("privy")).toEqual({ approvesPerTransaction: false, policyIsOnlyBound: false });
		// The one path with nothing between an agent and the key but the policy.
		expect(of("private-key")).toEqual({
			approvesPerTransaction: false,
			policyIsOnlyBound: true,
		});
	});
});
