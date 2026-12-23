import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode } from "../../lib/errors.js";
import { FakeNetwork } from "../../testing/network.js";
import { FakeServer, refusal, VERIFIED } from "../../testing/server.js";
import { apiLogin, apiSignTransaction, apiVerify } from "./client.js";

let network: FakeNetwork;
let server: FakeServer;

beforeEach(() => {
	network = new FakeNetwork().install();
	server = new FakeServer().install();
});
afterEach(() => void vi.unstubAllEnvs());

const login = () => apiLogin("user@example.com");
const verify = () => apiVerify("user@example.com", "123456");
const sign = () => apiSignTransaction("wallet-1", { to: "0x" }, "token-1");

describe("a request fibx-server turns down", () => {
	// The server's own word for it is "Unauthorized", which helps nobody.
	it("for its token is an expired session, with the way back in", async () => {
		server.answer = () => refusal(401, "Unauthorized");

		await expect(sign()).rejects.toMatchObject({
			code: ErrorCode.SESSION_EXPIRED,
			message: expect.stringContaining("fibx auth login <email>"),
		});
	});

	// Also a 401, but there is no session yet to have expired.
	it("for a mistyped code says that", async () => {
		server.answer = () => refusal(401, "Invalid OTP code");

		await expect(verify()).rejects.toMatchObject({
			code: ErrorCode.PRIVY_ERROR,
			message: "Invalid OTP code",
		});
	});

	it.each([
		[{ "Retry-After": "42" }, "Try again in 42 seconds."],
		[{}, "Try again in a minute."],
	])("for asking too often says how long to wait: %o", async (headers, advice) => {
		server.answer = () => refusal(429, "Too many requests.", headers as HeadersInit);

		await expect(login()).rejects.toThrow(advice);
	});

	/**
	 * Its validator puts a whole list of issues, as JSON, where the sentence
	 * belongs. A mistyped address printed a page of regular expressions.
	 */
	it("for what it was sent gives the validator's sentences alone", async () => {
		const issues = [
			{
				origin: "string",
				code: "invalid_format",
				format: "email",
				pattern: "/^(?!\\.)$/",
				path: ["email"],
				message: "Invalid email address",
			},
			{ code: "too_small", minimum: 4, path: ["code"], message: "OTP code is required" },
		];
		server.answer = () =>
			Response.json(
				{
					success: false,
					error: { name: "ZodError", message: JSON.stringify(issues, null, 2) },
				},
				{ status: 400 }
			);

		await expect(verify()).rejects.toMatchObject({
			code: ErrorCode.PRIVY_ERROR,
			message: "Invalid email address. OTP code is required",
		});
	});

	it("cannot drive the terminal its message is printed on", async () => {
		server.answer = () => refusal(400, "\x1b[2J\x1b]0;title\x07Failed to send\u202e OTP");

		await expect(login()).rejects.toThrow(/^\[2J\]0;titleFailed to send OTP$/);
	});

	it.each([
		["a proxy's error page", () => new Response("<h1>Bad gateway</h1>", { status: 502 })],
		["a list nobody can read", () => refusal(502, '[{"broken": ')],
		["nothing", () => new Response(null, { status: 502 })],
	])("in a way it does not is reported by its status: %s", async (_what, answer) => {
		server.answer = answer;

		await expect(login()).rejects.toMatchObject({
			code: ErrorCode.PRIVY_ERROR,
			message: "fibx-server answered with an error (502).",
		});
	});
});

/**
 * With a 200 taken at its word, `auth login` said "Code sent" for whatever page
 * happened to answer, and `auth verify` crashed on what was missing.
 */
describe("a success that did not come from fibx-server", () => {
	it.each([
		["a web page", () => new Response("<html>Welcome</html>")],
		["other JSON", () => Response.json({ status: "ok" })],
		["nothing", () => new Response(null)],
	])("is not taken for one: %s", async (_what, answer) => {
		server.answer = answer;

		for (const call of [login, verify, sign]) {
			await expect(call()).rejects.toMatchObject({
				code: ErrorCode.PRIVY_ERROR,
				message: expect.stringContaining("https://"),
			});
		}
	});

	it("is not a wallet either when its address is not one", async () => {
		server.answer = () => Response.json({ ...VERIFIED, walletAddress: "0x123" });

		await expect(verify()).rejects.toMatchObject({ code: ErrorCode.PRIVY_ERROR });
	});
});

describe("a server that cannot be reached", () => {
	it("is named, since FIBX_API_URL may point anywhere", async () => {
		vi.stubEnv("FIBX_API_URL", "http://localhost:3001");
		network.down.add("localhost:3001");

		await expect(login()).rejects.toMatchObject({
			code: ErrorCode.PRIVY_ERROR,
			message: expect.stringContaining("fibx-server at http://localhost:3001"),
		});
	});

	// It was reached, and may yet do what it was asked: the connection is fine.
	it("is told apart from one that takes too long", async () => {
		server.answer = () => Promise.reject(new DOMException("Too late", "TimeoutError"));

		await expect(login()).rejects.toMatchObject({
			code: ErrorCode.PRIVY_ERROR,
			message: expect.stringMatching(/did not answer within 30 seconds.*Wait a minute/),
		});
	});

	// How an MCP client passes on a setting its user left blank.
	it("is not what an empty FIBX_API_URL means", async () => {
		vi.stubEnv("FIBX_API_URL", "");

		await expect(verify()).resolves.toEqual(VERIFIED);
	});
});

describe("the session token", () => {
	it("goes along with a signature request, which nothing else needs", async () => {
		server.answer = ({ path }) =>
			path === "/auth/login"
				? Response.json({ success: true, message: "OTP sent successfully" })
				: Response.json({ signedTransaction: "0x02" });

		await login();
		await expect(sign()).resolves.toEqual({ signedTransaction: "0x02" });

		expect(server.requests).toEqual([
			{ path: "/auth/login", body: { email: "user@example.com" }, authorization: null },
			{
				path: "/sign/transaction",
				body: { walletId: "wallet-1", transaction: { to: "0x" } },
				authorization: "Bearer token-1",
			},
		]);
	});
});
