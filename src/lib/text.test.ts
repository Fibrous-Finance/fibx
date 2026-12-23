import { describe, expect, it } from "vitest";
import { plainText, redactUrls } from "./text.js";

const KEY = "a1B2c3D4e5F6a7B8c9D0e1F2a3B4c5D6";

describe("plainText", () => {
	// A token is free to call itself anything, and its name goes to a terminal.
	it("takes out what would drive a terminal", () => {
		const hostile = "\x1b]52;c;cm0gLXJm\x07USDC\x1b[2J\x1b[31m\r\x9b1A\x7f";

		expect(plainText(hostile)).toBe("]52;c;cm0gLXJmUSDC[2J[31m1A");
	});

	it("takes out what would make an address read as another", () => {
		expect(plainText("0x12\u202e34\u202c56\u200b78\u2066\u2069\ufeff")).toBe("0x12345678");
	});

	it("keeps the lines and columns of a longer message", () => {
		expect(plainText("  one\n\ttwo\n")).toBe("one\n\ttwo");
	});

	it("bounds the length and shows that it did", () => {
		expect(plainText("x".repeat(20), 8)).toBe("xxxxxxxx…");
		expect(plainText("x".repeat(8), 8)).toBe("xxxxxxxx");
	});
});

describe("redactUrls", () => {
	it.each([
		["a path", `https://rpc.example/v2/${KEY}`, "https://rpc.example/…"],
		["a query", `https://rpc.example/?apikey=${KEY}`, "https://rpc.example/…"],
		["a port", `https://rpc.example:8545/${KEY}`, "https://rpc.example:8545/…"],
		["credentials", `https://user:${KEY}@rpc.example/`, "https://rpc.example/…"],
		["a websocket", `wss://rpc.example/ws/${KEY}`, "wss://rpc.example/…"],
		["capitals", `HTTPS://RPC.example/${KEY}`, "https://rpc.example/…"],
		// The bracket used to end the match: "<url>]:8545/<key>".
		["an IPv6 host", `http://[::1]:8545/${KEY}`, "http://[::1]:8545/…"],
	])("leaves only the origin of a URL with %s", (_what, url, origin) => {
		expect(redactUrls(`URL: ${url} failed`)).toBe(`URL: ${origin} failed`);
	});

	it.each(['"', "'", "`", ")", ">", "]", "\n"])("ends a URL at %j", (end) => {
		expect(redactUrls(`(https://rpc.example/${KEY}${end} tail`)).toBe(
			`(https://rpc.example/…${end} tail`
		);
	});

	it("leaves a URL that holds nothing as it is", () => {
		expect(redactUrls("ask https://mainnet.base.org")).toBe("ask https://mainnet.base.org");
		expect(redactUrls("no URL at all")).toBe("no URL at all");
	});

	it("does every URL in the text", () => {
		expect(redactUrls(`http://a.example/${KEY} or http://b.example/${KEY}`)).toBe(
			"http://a.example/… or http://b.example/…"
		);
	});

	// Express answers a wrong path with "Cannot POST /v2/<key>", and viem puts
	// that body into the message below the URL.
	it("takes the key out of what the endpoint said about it as well", () => {
		const text = `URL: https://rpc.example/v2/${KEY}\nDetails: Cannot POST /v2/${KEY}`;

		expect(redactUrls(text)).toBe("URL: https://rpc.example/…\nDetails: Cannot POST /v2/…");
	});

	it("knows the key when punctuation follows the URL", () => {
		const text = `Asked https://rpc.example/${KEY}, which does not know ${KEY}.`;

		expect(redactUrls(text)).toBe("Asked https://rpc.example/… which does not know ….");
	});

	it("does so for a URL the text does not name", () => {
		const url = `https://rpc.example/v2/${KEY}?tier=free`;

		expect(redactUrls(`unknown project ${KEY} (tier free)`, [url])).toBe(
			"unknown project … (tier free)"
		);
	});

	it("keeps the words that a path and a sentence share", () => {
		const text = 'The contract function "x" reverted. Docs: https://viem.sh/docs/contract/read';

		expect(redactUrls(text)).toBe(
			'The contract function "x" reverted. Docs: https://viem.sh/…'
		);
	});
});
