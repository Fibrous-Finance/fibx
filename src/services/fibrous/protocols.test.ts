import { beforeEach, describe, expect, it, vi } from "vitest";
import { writeCache } from "../../lib/cache.js";
import { FakeNetwork } from "../../testing/network.js";
import { resetMachine } from "../../testing/wallet.js";
import { SUPPORTED_CHAINS } from "../chain/constants.js";
import { getProtocolNames } from "./protocols.js";

const names = () => getProtocolNames(SUPPORTED_CHAINS.base);

beforeEach(resetMachine);

describe("getProtocolNames", () => {
	it("maps protocol ids to display names, and asks once a day", async () => {
		const network = new FakeNetwork().install();

		expect(await names()).toEqual(new Map([[5, "Uniswap V3"]]));
		await names();

		expect(network.requests).toHaveLength(1);
	});

	// The names are decoration. A quote that failed because one could not be
	// fetched would be a swap the user cannot make for a cosmetic reason.
	it.each([
		["the endpoint fails", () => Promise.resolve(new Response("", { status: 503 }))],
		["nothing answers", () => Promise.reject(new TypeError("fetch failed"))],
		["the answer is not a list", () => Promise.resolve(Response.json({ no: "list" }))],
	])("is empty when %s", async (_what, answer) => {
		vi.stubGlobal("fetch", answer);

		await expect(names()).resolves.toEqual(new Map());
	});

	it("is empty when the cached entry is not a list", async () => {
		writeCache("protocols-base", { not: "a list" });
		new FakeNetwork().install();

		await expect(names()).resolves.toEqual(new Map());
	});
});
