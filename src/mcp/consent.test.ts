import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
	ElicitRequestSchema,
	type ClientCapabilities,
	type ElicitResult,
} from "@modelcontextprotocol/sdk/types.js";
import { ErrorCode } from "../lib/errors.js";
import { fromClient } from "./consent.js";

const FORMS: ClientCapabilities = { elicitation: { form: {} } };
const command = "fibx policy clear";

/** Asks through a client that can do `capabilities` and answers as `answer` does. */
async function ask(
	capabilities: ClientCapabilities,
	answer?: () => ElicitResult | Promise<ElicitResult>,
	signal = new AbortController().signal
): Promise<void> {
	const server = new McpServer({ name: "fibx", version: "0" });
	const client = new Client({ name: "host", version: "0" }, { capabilities });
	if (answer) client.setRequestHandler(ElicitRequestSchema, answer);
	const [near, far] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(far), client.connect(near)]);
	return fromClient(server, signal)("Remove everything?", command);
}

const undecided = {
	code: ErrorCode.CONFIRMATION_REQUIRED,
	message: expect.stringMatching(/Remove everything\?.*`fibx policy clear` in a terminal/),
	details: { command },
};

describe("the user's agreement", () => {
	it("is the box ticked and the form sent", async () => {
		await expect(
			ask(FORMS, () => ({ action: "accept", content: { confirm: true } }))
		).resolves.toBeUndefined();
	});

	it.each<[string, ElicitResult]>([
		["a form sent with the box as it was", { action: "accept", content: { confirm: false } }],
		["a refusal", { action: "decline" }],
		["a dialog closed", { action: "cancel" }],
		["a refusal with the box ticked", { action: "decline", content: { confirm: true } }],
	])("is not %s, and the model is told not to insist", async (_what, answer) => {
		await expect(ask(FORMS, () => answer)).rejects.toMatchObject({
			code: ErrorCode.CONFIRMATION_REQUIRED,
			message: expect.stringContaining("Do not ask again"),
		});
	});

	// Clients that fill in forms by themselves, and ones that do it badly.
	it.each<[string, ElicitResult]>([
		["an empty form", { action: "accept" }],
		["a form without the box", { action: "accept", content: {} }],
		["a yes in words", { action: "accept", content: { confirm: "yes" } }],
	])("is not %s", async (_what, answer) => {
		await expect(ask(FORMS, () => answer)).rejects.toMatchObject({
			code: ErrorCode.CONFIRMATION_REQUIRED,
		});
	});
});

/** Then it is the user's to run, and the error says what. */
describe("without an answer", () => {
	afterEach(() => void vi.useRealTimers());

	it.each<[string, ClientCapabilities]>([
		["cannot ask", {}],
		["can only open links", { elicitation: { url: {} } }],
	])("names the command where the client %s", async (_what, capabilities) => {
		await expect(ask(capabilities)).rejects.toMatchObject(undecided);
	});

	it("names the command when the client fails to ask after all", async () => {
		await expect(
			ask(FORMS, () => Promise.reject(new Error("no window to draw in")))
		).rejects.toMatchObject(undecided);
	});

	it("stops waiting after five minutes", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const attempt = ask(FORMS, () => new Promise(() => {}));
		const outcome = expect(attempt).rejects.toMatchObject(undecided);

		await vi.advanceTimersByTimeAsync(5 * 60 * 1000);

		await outcome;
	});

	it("stops when the call it belongs to is cancelled", async () => {
		const call = new AbortController();
		const attempt = ask(
			FORMS,
			() => {
				call.abort();
				return new Promise(() => {});
			},
			call.signal
		);

		await expect(attempt).rejects.toMatchObject({ code: ErrorCode.CONFIRMATION_REQUIRED });
	});
});
