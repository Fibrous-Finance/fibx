import { z } from "zod";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { FIBX_API_URL_DEFAULT } from "../../lib/config.js";
import { plainText } from "../../lib/text.js";

const REQUEST_TIMEOUT_MS = 30_000;

function getBaseUrl(): string {
	// Not `??`: an MCP client passes a setting its user left blank as "".
	return process.env.FIBX_API_URL || FIBX_API_URL_DEFAULT;
}

const errorSchema = z.object({ error: z.object({ message: z.string() }) });
const issuesSchema = z.array(z.object({ message: z.string() }));

/**
 * The server's own words. When its validator turned the request down, they are
 * a list of issues as JSON, and the sentences are inside.
 */
function serverMessage(body: unknown): string | undefined {
	const parsed = errorSchema.safeParse(body);
	if (!parsed.success) return undefined;
	const { message } = parsed.data.error;
	if (!message.startsWith("[")) return plainText(message, 300) || undefined;
	try {
		const issues = issuesSchema.parse(JSON.parse(message));
		return plainText(issues.map((issue) => issue.message).join(". "), 300) || undefined;
	} catch {
		return undefined;
	}
}

function failure({ status, headers }: Response, body: unknown, signedIn: boolean): FibxError {
	// Without a token there is no session to expire: a mistyped one-time code is
	// a 401 as well.
	if (status === 401 && signedIn) {
		return new FibxError(
			ErrorCode.SESSION_EXPIRED,
			"Session expired. Run `fibx auth login <email>` to sign in again."
		);
	}
	if (status === 429) {
		const seconds = Number(headers.get("retry-after"));
		const wait = seconds > 0 ? ` in ${seconds} seconds` : " in a minute";
		return new FibxError(ErrorCode.PRIVY_ERROR, `Too many attempts. Try again${wait}.`);
	}
	return new FibxError(
		ErrorCode.PRIVY_ERROR,
		serverMessage(body) ?? `fibx-server answered with an error (${status}).`
	);
}

async function request<T>(
	path: string,
	body: Record<string, unknown>,
	schema: z.ZodType<T>,
	token?: string
): Promise<T> {
	let response: Response;
	try {
		response = await fetch(`${getBaseUrl()}${path}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(token ? { Authorization: `Bearer ${token}` } : {}),
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	} catch (error) {
		const isLate = error instanceof Error && error.name === "TimeoutError";
		throw new FibxError(
			ErrorCode.PRIVY_ERROR,
			isLate
				? `fibx-server at ${getBaseUrl()} did not answer within ${REQUEST_TIMEOUT_MS / 1000} seconds, and may still be at it. Wait a minute, then try again.`
				: `Could not reach fibx-server at ${getBaseUrl()}. Check the connection and try again.`,
			undefined,
			{ cause: error }
		);
	}

	const answer: unknown = await response.json().catch(() => null);
	if (!response.ok) throw failure(response, answer, token !== undefined);
	const parsed = schema.safeParse(answer);
	if (parsed.success) return parsed.data;
	throw new FibxError(
		ErrorCode.PRIVY_ERROR,
		`What answers at ${getBaseUrl()} is not fibx-server. Check FIBX_API_URL if you set it.`
	);
}

const sentSchema = z.object({ success: z.literal(true) });

export async function apiLogin(email: string): Promise<void> {
	await request("/auth/login", { email }, sentSchema);
}

const verifiedSchema = z.object({
	userId: z.string(),
	walletId: z.string(),
	walletAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
	token: z.string(),
	isExisting: z.boolean(),
});

export async function apiVerify(
	email: string,
	code: string
): Promise<z.infer<typeof verifiedSchema>> {
	return request("/auth/verify", { email, code }, verifiedSchema);
}

const signedSchema = z.object({ signedTransaction: z.string() });

export async function apiSignTransaction(
	walletId: string,
	transaction: Record<string, unknown>,
	token: string
): Promise<z.infer<typeof signedSchema>> {
	return request("/sign/transaction", { walletId, transaction }, signedSchema, token);
}
