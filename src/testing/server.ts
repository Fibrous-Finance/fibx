import { vi } from "vitest";
import { FIBX_API_URL_DEFAULT } from "../lib/config.js";
import { WALLET } from "./wallet.js";

interface ServerRequest {
	path: string;
	body: unknown;
	authorization: string | null;
}

/** What the real one answers a correct one-time code with. */
export const VERIFIED = {
	userId: "did:privy:user-1",
	walletId: "wallet-1",
	walletAddress: WALLET,
	token: "header.e30.signature",
	isExisting: true,
};

/** fibx-server's own errors, e.g. `refusal(401, "Invalid OTP code")`. */
export const refusal = (status: number, message: string, headers?: HeadersInit) =>
	Response.json({ error: { code: "WHATEVER", message } }, { status, headers });

/**
 * fibx-server behind the global fetch, for signing in with Privy. Install it
 * after a FakeNetwork, which then answers for every other address.
 */
export class FakeServer {
	readonly requests: ServerRequest[] = [];
	answer: (request: ServerRequest) => Response | Promise<Response> = ({ path }) =>
		path === "/auth/verify"
			? Response.json(VERIFIED)
			: Response.json({ success: true, message: "OTP sent successfully" });

	install(): this {
		const elsewhere = globalThis.fetch;
		vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
			const request = new Request(input, init);
			if (!request.url.startsWith(FIBX_API_URL_DEFAULT)) return elsewhere(input, init);
			const received = {
				path: new URL(request.url).pathname,
				body: (await request.json()) as unknown,
				authorization: request.headers.get("authorization"),
			};
			this.requests.push(received);
			return this.answer(received);
		});
		return this;
	}
}
