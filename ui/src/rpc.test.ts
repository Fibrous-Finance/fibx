import { describe, expect, it } from "vitest";
import type { App } from "@modelcontextprotocol/ext-apps";
import { callAsPerson, callJson } from "./rpc.js";
import { fail, fakeApp } from "./test-utils.js";

/** An app whose every call gives this result, whatever its shape. */
const answering = (text: string, isError?: boolean) =>
	({
		callServerTool: async () => ({ content: [{ type: "text", text }], isError }),
	}) as unknown as App;

describe("callJson", () => {
	it("returns the tool's JSON", async () => {
		await expect(callJson(answering('{"uri":"wc:abc"}'), "t")).resolves.toEqual({
			uri: "wc:abc",
		});
	});

	it("throws a failure with everything the server said about it", async () => {
		const body = {
			success: false,
			error: "Blocked by policy",
			code: "POLICY_BLOCKED",
			rawMessage: "raw",
			details: { rule: "maxValue" },
		};
		// A host that dropped `isError` must not turn a refusal into a result.
		for (const isError of [true, undefined]) {
			await expect(
				callJson(answering(JSON.stringify(body), isError), "t")
			).rejects.toMatchObject({
				name: "ToolError",
				message: "Blocked by policy",
				code: "POLICY_BLOCKED",
				raw: "raw",
				details: { rule: "maxValue" },
			});
		}
	});

	// The SDK's own refusals: no JSON, and no code, because no handler ran.
	it("throws a failure that is only a sentence", async () => {
		await expect(callJson(answering("nope, not json", true), "t")).rejects.toMatchObject({
			name: "ToolError",
			message: "nope, not json",
			code: undefined,
		});
	});
});

describe("callAsPerson", () => {
	const names = (app: ReturnType<typeof fakeApp>) => app.calls.map((c) => c.name);

	it("calls the tool only the app can see", async () => {
		const app = fakeApp({ app_logout: { ok: true }, logout: { ok: false } });
		await expect(callAsPerson(app, "logout")).resolves.toEqual({ ok: true });
		expect(names(app)).toEqual(["app_logout"]);
	});

	// A host on version 1 of the SDK puts a prefix before what the server said.
	it.each([
		["the server has no such tool", "Tool app_logout not found"],
		["it is switched off", "Tool app_logout disabled"],
		["an older host passes that on", "MCP error -32602: Tool app_logout disabled"],
		["the host turns the name down itself", "Unknown tool: app_logout"],
	])("falls back to the plain tool when %s", async (_why, message) => {
		const answer = () => {
			throw new Error(message);
		};
		const app = fakeApp({ app_logout: answer, logout: { ok: true } });
		await expect(callAsPerson(app, "logout")).resolves.toEqual({ ok: true });
		expect(names(app)).toEqual(["app_logout", "logout"]);
	});

	// These writes are not to be made twice.
	it.each([
		["refused by the server", fail("VALIDATION_ERROR", 'Token "X" not found on base.')],
		["given bad arguments", new Error("Input validation error: rule")],
		[
			"not answered",
			() => {
				throw new Error("MCP error -32001: Request timed out");
			},
		],
	])("does not try the other one when the call was %s", async (_why, answer) => {
		const app = fakeApp({ app_set_policy_rule: answer, set_policy_rule: { ok: true } });
		await expect(callAsPerson(app, "set_policy_rule")).rejects.toThrow();
		expect(names(app)).toEqual(["app_set_policy_rule"]);
	});
});
