import {
	Client,
	InMemoryTransport,
	type CallToolResult,
	type ClientCapabilities,
	type RequestOptions,
} from "@modelcontextprotocol/client";
import { createServer, type ServerOptions } from "../mcp/server.js";

interface HostOptions extends Partial<ServerOptions> {
	/** The host draws MCP Apps, so it keeps app-only tools from its model. */
	drawsApps?: boolean;
	/** Answers the server's questions. Without it the host cannot be asked any. */
	answer?: (question: string) => "accept" | "decline";
}

/** A host with the FibX server attached, as a model's client sees it. */
export async function connectHost({ drawsApps, answer, ...options }: HostOptions = {}) {
	const { server } = createServer({ version: "0.0.0-test", ...options });
	const capabilities: ClientCapabilities = {
		...(answer ? { elicitation: { form: {} } } : {}),
		...(drawsApps
			? {
					extensions: {
						"io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
					},
				}
			: {}),
	};
	const client = new Client({ name: "test-host", version: "0" }, { capabilities });
	const questions: string[] = [];
	if (answer) {
		client.setRequestHandler("elicitation/create", ({ params }) => {
			questions.push(params.message);
			const action = answer(params.message);
			return action === "accept" ? { action, content: { confirm: true } } : { action };
		});
	}

	const [near, far] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(far), client.connect(near)]);

	const call = (
		name: string,
		args: Record<string, unknown> = {},
		options?: RequestOptions
	): Promise<CallToolResult> => client.callTool({ name, arguments: args }, options);

	return {
		client,
		questions,
		call,
		/** The JSON a tool answered with, from its last text block. */
		ask: async (name: string, args?: Record<string, unknown>, options?: RequestOptions) =>
			readJson(await call(name, args, options)),
	};
}

export function readJson({ content }: CallToolResult): Record<string, unknown> {
	const texts = content.flatMap((block) => (block.type === "text" ? [block.text] : []));
	return JSON.parse(texts.at(-1)!) as Record<string, unknown>;
}
