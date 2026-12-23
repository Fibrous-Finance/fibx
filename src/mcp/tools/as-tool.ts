import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type {
	CallToolResult,
	ImageContent,
	ServerNotification,
	ServerRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { ErrorCode, FibxError, findFibxError } from "../../lib/errors.js";
import { explainError, rawErrorText } from "../../lib/explain-error.js";

/** What a tool's handler gets besides its arguments. */
export interface ToolContext {
	/** Aborted when the client cancels the call, times out, or goes away. */
	signal: AbortSignal;
	/** Tells a client that is waiting what is happening. */
	report: (message: string) => void;
}

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;
type Work<Args, Data extends object> = (args: Args, context: ToolContext) => Promise<Data>;

/**
 * Makes an MCP tool callback out of a handler that returns data and throws.
 *
 * A failure is an ordinary result with `isError`, so the model reads the reason
 * and the code and can act on them, rather than a protocol error it never sees.
 *
 * `illustrate` returns pictures as data URIs. They travel as images of their
 * own: inside the JSON, base64 costs the model tokens and shows nobody anything.
 */
export function asTool<Args, Data extends object>(
	work: Work<Args, Data>,
	illustrate?: (data: Data) => Promise<string[]>
) {
	return (args: Args, extra: Extra): Promise<CallToolResult> =>
		withProgress(extra, async (context) => {
			const data = await work(args, context);
			const { content } = reply(data);
			const images = illustrate ? await illustrate(data) : [];
			return { content: [...content, ...images.map(toImage)] };
		});
}

async function withProgress(
	extra: Extra,
	answer: (context: ToolContext) => Promise<CallToolResult>
): Promise<CallToolResult> {
	const progress = trackProgress(extra);
	try {
		return await answer({ signal: extra.signal, report: progress.report });
	} catch (error) {
		return failure(error);
	} finally {
		progress.stop();
	}
}

/** A call that sends transactions, by what it asked for. */
interface Attempt {
	/** Aborted when its client stopped waiting for it. */
	signal: AbortSignal;
	result: Promise<CallToolResult>;
	/** The same was asked for while it ran, for which a client that still waits has no reason. */
	askedAgain?: boolean;
	/** When it ended, if perhaps nobody was there to hear how. */
	endedAt?: number;
}

/**
 * Not every client says when it stops waiting: the Python SDK 1.x does not. So an
 * answer that took longer than any client is known to wait at the least may not
 * have been heard.
 */
const SURELY_HEARD_MS = 4_000;

/** How long an answer stays for the same request, if its client gave up, and if it may have. */
const KEEP_UNHEARD_MS = 60 * 60_000;
const KEEP_DOUBTFUL_MS = 10 * 60_000;

/**
 * asTool, for a tool that sends transactions.
 *
 * When a client gives up on a slow call, its answer is dropped. The transaction
 * may be out by that time, or on its way out: a request is open on somebody's
 * phone. The model knows only that the call failed, tries again, and pays twice.
 * So the same request waits for the one before it, and is handed that one's answer
 * instead of sending anything. Someone who does want it twice asks once more.
 *
 * `identify` returns what makes two calls the same: not the slippage a model
 * may have adjusted, only the money and where it goes.
 */
export function asWriteTool<Args extends { simulate?: boolean }, Data extends object>(
	identify: (args: Args) => Promise<readonly string[]>,
	work: Work<Args, Data>
) {
	const attempts = new Map<string, Attempt>();

	async function once(args: Args, context: ToolContext): Promise<CallToolResult> {
		const startedAt = Date.now();
		const run = async () => reply(await work(args, context));
		const key = JSON.stringify(await identify(args)).toLowerCase();

		for (let before = attempts.get(key); before; before = attempts.get(key)) {
			const isRunning = before.endedAt === undefined;
			if (before.signal.aborted) {
				if (isRunning) context.report("Waiting for an earlier call for exactly this");
			} else if (args.simulate) {
				// Its client most likely heard it, and this one sends nothing.
				return run();
			} else if (isRunning) {
				before.askedAgain = true;
				return failure(UNDER_WAY);
			}
			const result = await before.result;
			// Nobody hears this call's answer either, so it stays for the next one.
			if (context.signal.aborted) return result;
			if (attempts.get(key) === before) attempts.delete(key);
			const age = Date.now() - (before.endedAt ?? Date.now());
			const isKept = age < (before.signal.aborted ? KEEP_UNHEARD_MS : KEEP_DOUBTFUL_MS);
			if (isKept && mayHavePaid(result)) return handOver(result);
		}
		if (args.simulate) return run();

		const attempt: Attempt = { signal: context.signal, result: run().catch(failure) };
		attempts.set(key, attempt);
		const result = await attempt.result;
		const isHeard =
			!context.signal.aborted &&
			!attempt.askedAgain &&
			Date.now() - startedAt < SURELY_HEARD_MS;
		if (!isHeard && mayHavePaid(result)) attempt.endedAt = Date.now();
		else attempts.delete(key);
		return result;
	}

	return (args: Args, extra: Extra): Promise<CallToolResult> =>
		withProgress(extra, (context) => once(args, context));
}

const UNDER_WAY = new FibxError(
	ErrorCode.TX_UNCONFIRMED,
	"Another call is sending exactly this right now, so nothing was sent for this one. Wait for that call, " +
		"or look for it with get_activity. If the user wants it done twice, call again after it has ended."
);

const handOver = (result: CallToolResult): CallToolResult => ({
	...result,
	content: [
		{
			type: "text",
			text:
				"Nothing was sent now. There was a call for exactly this before, its transaction went out, or may have, and its " +
				"answer may never have arrived. This is it. Look into that one first. If the user wants it done a second time, " +
				"call again.",
		},
		...result.content,
	],
});

const HASH = /"(?:txHash|hash)": "0x/;
const LANDED_OR_UNKNOWN: readonly unknown[] = [
	ErrorCode.TX_UNCONFIRMED,
	ErrorCode.TX_REVERTED,
	ErrorCode.TX_REPLACED,
];

interface Details {
	approval?: { status: string };
}

/**
 * Whether a call moved money, or may have. One that a node refused did not, and
 * nor did one that got no further than its approval.
 */
function mayHavePaid({ content, isError }: CallToolResult): boolean {
	const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).at(-1);
	if (text === undefined) return false;
	if (!isError) return HASH.test(text);
	const { code, details = {} } = JSON.parse(text) as { code?: string; details?: Details };
	if (details.approval && details.approval.status !== "confirmed") return false;
	return LANDED_OR_UNKNOWN.includes(code) || "completed" in details || "sent" in details;
}

const reply = (data: object): CallToolResult => ({
	content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
});

function toImage(dataUri: string): ImageContent {
	const [, mimeType = "", data = ""] = /^data:([^;]+);base64,(.*)$/s.exec(dataUri) ?? [];
	return { type: "image", mimeType, data };
}

function failure(error: unknown): CallToolResult {
	const { code, message, details } = explainError(error);
	const typed = findFibxError(error) !== null;
	return {
		...reply({
			success: false,
			error: message,
			code,
			...(details ? { details } : {}),
			// Ours already say everything; viem's one-line summary may not.
			...(typed && code !== ErrorCode.SIMULATION_FAILED
				? {}
				: { rawMessage: rawErrorText(error) }),
		}),
		isError: true,
	};
}

const HEARTBEAT_MS = 10_000;

/**
 * Progress for a client that asked for it. Repeated while nothing changes,
 * because many clients restart their timeout on each one, and a person looking
 * for their phone takes longer than a minute.
 */
function trackProgress({ _meta, sendNotification }: Extra) {
	const progressToken = _meta?.progressToken;
	if (progressToken === undefined) return { report: () => {}, stop: () => {} };

	let progress = 0;
	let message: string | undefined;
	const send = () => {
		progress += 1;
		sendNotification({
			method: "notifications/progress",
			params: { progressToken, progress, ...(message ? { message } : {}) },
		}).catch(() => {
			// Nobody left to tell. The signal says so to the work itself.
		});
	};
	const timer = setInterval(send, HEARTBEAT_MS);
	return {
		report: (text: string) => {
			message = text;
			send();
		},
		stop: () => clearInterval(timer),
	};
}
