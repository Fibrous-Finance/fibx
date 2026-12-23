import type { App } from "@modelcontextprotocol/ext-apps";
import { parseToolJson } from "./status.js";

type CallOptions = Parameters<App["callServerTool"]>[1];
export type ToolResult = {
	content?: { type: string; text?: string; mimeType?: string; data?: string }[];
	isError?: boolean;
};

type FailureBody = {
	success?: boolean;
	error?: string;
	rawMessage?: string;
	code?: string;
	details?: unknown;
};

/**
 * A tool that ran and failed. `code` is the server's own (src/lib/errors.ts) and
 * is missing only when the failure came from before the handler — arguments that
 * did not validate, a tool that does not exist. Anything thrown that is not one
 * of these is the call itself failing, which says nothing about what the server
 * did.
 */
export class ToolError extends Error {
	constructor(
		message: string,
		public readonly code: string | undefined,
		public readonly raw?: string,
		public readonly details?: unknown
	) {
		super(message);
		this.name = "ToolError";
	}
}

/** Decodes a tool result, or throws the failure it carries. */
export function readResult<T>(result: ToolResult): T {
	let body: FailureBody;
	try {
		body = parseToolJson<FailureBody>(result);
	} catch (e) {
		if (!result.isError) throw e;
		// The SDK's own failures are a sentence, not JSON.
		const text = result.content?.find((c) => c.type === "text")?.text;
		throw new ToolError(text ?? "The tool call failed.", undefined);
	}
	if (result.isError || body.success === false) {
		throw new ToolError(
			body.error ?? body.rawMessage ?? "The tool call failed.",
			body.code,
			body.rawMessage,
			body.details
		);
	}
	return body as T;
}

/**
 * Whether this is the result of an earlier call for the same thing. The server
 * hands that over, and sends nothing, when the earlier call was cut off after
 * its transaction went out. It says so in a sentence ahead of the JSON.
 */
export function isOfEarlierCall({ content = [] }: ToolResult): boolean {
	return content.filter((c) => c.type === "text").length > 1;
}

/** The picture a result carries beside its JSON, as a data URI. */
export function pictureIn({ content = [] }: ToolResult): string | undefined {
	const picture = content.find((c) => c.type === "image");
	return picture && `data:${picture.mimeType};base64,${picture.data}`;
}

export async function callJson<T>(
	app: App,
	name: string,
	args: Record<string, unknown> = {},
	options?: CallOptions
): Promise<T> {
	return readResult<T>(await app.callServerTool({ name, arguments: args }, options));
}

/** The actions a model may not take on its own, and a person pressing a button here may. */
type PersonalTool = "set_policy_rule" | "clear_policy_rule" | "connect_wallet" | "logout";

/**
 * Calls the twin of a tool that only this app can see. The plain one refuses to
 * loosen the policy or to drop an imported key without asking a person, and a
 * press here is that person. A server whose host never said it renders apps has
 * no twins; the plain tool then asks in its own way.
 */
export async function callAsPerson<T>(
	app: App,
	name: PersonalTool,
	args: Record<string, unknown> = {},
	read: (result: ToolResult) => T = readResult
): Promise<T> {
	const call = async (tool: string) =>
		read(await app.callServerTool({ name: tool, arguments: args }));
	try {
		return await call(`app_${name}`);
	} catch (e) {
		if (!isUnknownTool(e)) throw e;
		return call(name);
	}
}

/** A coded failure came from a handler, so its tool exists whatever the text says. */
export function isUnknownTool(e: unknown): boolean {
	if (e instanceof ToolError && e.code !== undefined) return false;
	const message = e instanceof Error ? e.message : String(e);
	return /\b(?:unknown|no such) tool\b|\btool\b[^:]*\b(?:not found|disabled|does not exist)\b|\bmethod not found\b/i.test(
		message
	);
}
