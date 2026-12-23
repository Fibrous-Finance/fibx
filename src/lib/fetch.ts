import { setTimeout as sleep } from "node:timers/promises";
import { plainText } from "./text.js";

/** What a host answered, for an error message: one line, and nothing a terminal would act on. */
const quote = (body: string) => plainText(body.replace(/\s+/g, " "), 200);

/** A response that arrived and was not a success. */
class HttpError extends Error {
	constructor(
		readonly status: number,
		body: string
	) {
		super(`HTTP ${status}${body ? `: ${quote(body)}` : ""}`);
		this.name = "HttpError";
	}
}

/** JSON.parse quotes what it cannot read as it is, escape codes and all. */
function parseJson(body: string): unknown {
	try {
		return JSON.parse(body);
	} catch {
		throw new Error(
			body ? `the response is not JSON: ${quote(body)}` : "the response is empty"
		);
	}
}

export interface FetchJsonOptions {
	/** Sent as a JSON POST. A GET without it. */
	body?: unknown;
	timeoutMs?: number;
	/** Further attempts after the first, for failures another attempt can fix. */
	retries?: number;
}

/** A 4xx says the request is wrong, and it will be just as wrong the next time. */
function isWorthRetrying(error: unknown): boolean {
	return (
		!(error instanceof HttpError) || error.status >= 500 || [408, 429].includes(error.status)
	);
}

export async function fetchJson(
	url: string,
	{ body, timeoutMs = 15_000, retries = 2 }: FetchJsonOptions = {}
): Promise<unknown> {
	for (let attempt = 0; ; attempt++) {
		try {
			const response = await fetch(url, {
				signal: AbortSignal.timeout(timeoutMs),
				...(body === undefined
					? {}
					: {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify(body),
						}),
			});
			if (!response.ok) {
				throw new HttpError(response.status, await response.text().catch(() => ""));
			}
			return parseJson(await response.text());
		} catch (error) {
			if (attempt >= retries || !isWorthRetrying(error)) throw error;
			// Jitter, so clients that failed together do not return together.
			await sleep(500 * 2 ** attempt + Math.random() * 100);
		}
	}
}
