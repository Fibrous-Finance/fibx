import { describe, expect, it, vi } from "vitest";
import { fetchJson } from "./fetch.js";

// The pauses between two attempts.
vi.mock("node:timers/promises", () => ({ setTimeout: () => Promise.resolve() }));

const URL = "https://api.example/tokens";

/** What the host answers, one after the other. The last one stays. */
function serve(...answers: (() => Response)[]) {
	const asked = vi.fn((_url: string, _init: RequestInit) => {
		const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
		return Promise.resolve(answer());
	});
	vi.stubGlobal("fetch", asked);
	return asked;
}
const say =
	(body: string, status = 200) =>
	() =>
		new Response(body, { status });

describe("fetchJson", () => {
	it("gives back what the host answered", async () => {
		serve(say('{"a":[1]}'));

		await expect(fetchJson(URL)).resolves.toEqual({ a: [1] });
	});

	it("posts a body as JSON", async () => {
		const asked = serve(say("{}"));

		await fetchJson(URL, { body: { wallet: "0x1" } });

		expect(asked.mock.calls[0]![1]).toMatchObject({
			method: "POST",
			body: '{"wallet":"0x1"}',
			headers: { "Content-Type": "application/json" },
		});
	});

	it("asks again when that can help, and not when it cannot", async () => {
		const recovering = serve(say("busy", 503), say("slow down", 429), say("[]"));
		await expect(fetchJson(URL)).resolves.toEqual([]);
		expect(recovering).toHaveBeenCalledTimes(3);

		const refusing = serve(say("no such chain", 404));
		await expect(fetchJson(URL)).rejects.toThrow("HTTP 404: no such chain");
		expect(refusing).toHaveBeenCalledTimes(1);
	});
});

/** Whatever a host answers ends up in an error message, and that on a terminal. */
describe("what a failed request says", () => {
	const HOSTILE = "\x1b]52;c;cm0=\x07\x1b[2J<html>\r\n\t<b>Sign in\u202e</b>";
	const HARMLESS = "]52;c;cm0=[2J<html> <b>Sign in</b>";

	// JSON.parse quotes the text it choked on, with every escape code in it.
	it("is safe to print for an answer that is not JSON", async () => {
		serve(say(HOSTILE));

		await expect(fetchJson(URL)).rejects.toMatchObject({
			message: `the response is not JSON: ${HARMLESS}`,
		});
	});

	it("is safe to print for an error page", async () => {
		serve(say(HOSTILE, 403));

		await expect(fetchJson(URL)).rejects.toMatchObject({
			message: `HTTP 403: ${HARMLESS}`,
		});
	});

	it("does not end in the middle of a sentence when there was no answer in it", async () => {
		serve(say(""));
		await expect(fetchJson(URL)).rejects.toThrow("the response is empty");

		serve(say("", 502));
		await expect(fetchJson(URL)).rejects.toThrow(/^HTTP 502$/);
	});

	it("does not bring a whole page along", async () => {
		serve(say("<p>".repeat(1_000)));

		await expect(fetchJson(URL)).rejects.toMatchObject({
			message: expect.stringMatching(/^.{100,250}$/),
		});
	});
});
