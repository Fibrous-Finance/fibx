import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { paths } from "../../lib/config.js";
import { ErrorCode } from "../../lib/errors.js";
import { resetMachine } from "../../testing/wallet.js";
import { getChainConfig, SUPPORTED_CHAINS } from "../chain/constants.js";
import { configService } from "./config.js";

beforeEach(resetMachine);

const CONFIG_FILE = join(paths.config, "config.json");
const MINE = "https://rpc.example.com/v2/key";

function writeRaw(contents: string): void {
	mkdirSync(paths.config, { recursive: true });
	writeFileSync(CONFIG_FILE, contents);
}

describe("a custom RPC", () => {
	// Whoever set one chose who sees their addresses. The built-in ones are not a
	// fallback for it.
	it("is the only endpoint of its chain, and of no other", () => {
		configService.setRpcUrl("base", MINE);

		expect(getChainConfig("base").rpcUrls).toEqual([MINE]);
		expect(getChainConfig("monad").rpcUrls).toEqual(SUPPORTED_CHAINS.monad.rpcUrls);
	});

	// Its URL usually has an API key in it, and 0.10 left the file to everybody.
	it("is kept where nobody else can read it", () => {
		configService.setRpcUrl("base", MINE);
		expect(statSync(CONFIG_FILE).mode & 0o777).toBe(0o600);

		chmodSync(CONFIG_FILE, 0o644);
		configService.getRpcUrl("base");
		expect(statSync(CONFIG_FILE).mode & 0o777).toBe(0o600);
	});

	it("goes without taking the others along", () => {
		configService.setRpcUrl("base", MINE);
		configService.setRpcUrl("monad", MINE);

		configService.resetRpcUrl("base");

		expect(configService.getConfig().rpcUrls).toEqual({ monad: MINE });
	});

	// The CLI drops a bad endpoint while the MCP server beside it is running.
	it("is gone at once when another process deletes it", () => {
		configService.setRpcUrl("base", MINE);
		writeRaw('{"rpcUrls":{}}');

		expect(getChainConfig("base").rpcUrls).toEqual(SUPPORTED_CHAINS.base.rpcUrls);
	});
});

/**
 * Read as empty, it sent every address back to the public endpoints without a
 * word to the person who had moved off them.
 */
describe("a damaged configuration", () => {
	it.each([
		["cut off", '{"rpcUrls": {"base": "https://rpc.ex'],
		["empty", ""],
		["of another shape", '{"rpcUrls": ["https://rpc.example.com"]}'],
	])("stops everything that would go to a chain, and names the file: %s", (_how, contents) => {
		writeRaw(contents);

		for (const read of [configService.getConfig, () => getChainConfig("monad")]) {
			expect(read).toThrow(
				expect.objectContaining({
					code: ErrorCode.VALIDATION_ERROR,
					message: expect.stringContaining(CONFIG_FILE),
				})
			);
		}
		expect(readFileSync(CONFIG_FILE, "utf-8")).toBe(contents);
	});

	it("is not written over by a change to one chain", () => {
		writeRaw("{");

		expect(() => configService.setRpcUrl("base", MINE)).toThrow("cannot be read");
		expect(() => configService.resetRpcUrl("base")).toThrow("cannot be read");
		expect(readFileSync(CONFIG_FILE, "utf-8")).toBe("{");
	});

	it("goes when everything is reset", () => {
		writeRaw("{");

		expect(configService.resetAll()).toBe(true);

		expect(getChainConfig("base").rpcUrls).toEqual(SUPPORTED_CHAINS.base.rpcUrls);
	});
});
