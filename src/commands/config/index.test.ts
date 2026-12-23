import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { paths } from "../../lib/config.js";
import { SUPPORTED_CHAINS } from "../../services/chain/constants.js";
import { fibx, fibxJson } from "../../testing/cli.js";
import { FakeNetwork } from "../../testing/network.js";
import { withoutTerminal } from "../../testing/terminal.js";
import { resetMachine } from "../../testing/wallet.js";

let network: FakeNetwork;

beforeEach(() => {
	resetMachine();
	network = new FakeNetwork().install();
	withoutTerminal();
});

const MINE = "https://rpc.example.com/v2/key";
const [BUILT_IN] = SUPPORTED_CHAINS.base.rpcUrls;

function writeConfig(contents: string): void {
	mkdirSync(paths.config, { recursive: true });
	writeFileSync(join(paths.config, "config.json"), contents);
}

describe("fibx config", () => {
	it("takes an endpoint, shows it, and goes back", async () => {
		network.hosts.set("rpc.example.com", "base");

		expect((await fibx("config", "set-rpc", "BASE", MINE)).exitCode).toBe(0);
		expect((await fibx("config", "get-rpc", "base")).stdout).toContain(`Custom: ${MINE}`);
		expect((await fibx("config", "list")).stdout).toMatch(/base\s+https:\/\/rpc\.example/);
		expect((await fibx("config", "reset-rpc", "base")).stdout).toContain(
			"back on the built-in"
		);

		const { stdout } = await fibx("config", "get-rpc", "base");
		expect(stdout).toContain(BUILT_IN);
		expect(stdout).not.toContain(MINE);
	});

	it("says so when there was nothing to reset", async () => {
		expect((await fibx("config", "reset-rpc")).stdout).toContain("Nothing to reset");
	});

	it("does the same in JSON", async () => {
		network.hosts.set("rpc.example.com", "base");
		const ask = async (...args: string[]) => (await fibxJson("config", ...args)).data;

		await expect(ask("set-rpc", "base", MINE)).resolves.toMatchObject({ ok: true, url: MINE });
		await expect(ask("get-rpc", "base")).resolves.toMatchObject({ url: MINE, custom: true });
		await expect(ask("list")).resolves.toEqual({ rpcUrls: { base: MINE } });
		await expect(ask("reset-rpc")).resolves.toMatchObject({ ok: true, changed: true });
		await expect(ask("reset-rpc")).resolves.toMatchObject({ ok: true, changed: false });
		await expect(ask("get-rpc", "base")).resolves.toMatchObject({
			url: BUILT_IN,
			custom: false,
		});
	});

	it.each([
		["set-rpc", "base", "http://rpc.example.com"],
		["get-rpc", "citrea"],
		["reset-rpc", "citrea"],
	])("refuses a wrong command line in JSON too: %s %s", async (...args) => {
		const { exitCode, data } = await fibxJson("config", ...args);

		expect(exitCode).toBe(2);
		expect(data).toMatchObject({ error: true, message: expect.any(String) });
	});

	// Citrea was withdrawn; files from before still name it.
	it("does not list a chain it no longer offers", async () => {
		writeConfig(JSON.stringify({ rpcUrls: { citrea: MINE, base: MINE } }));

		expect((await fibx("config", "list")).stdout).not.toContain("citrea");
		expect((await fibxJson("config", "list")).data).toEqual({ rpcUrls: { base: MINE } });
	});

	// The error everything else fails with names this command.
	it("is the way out of a damaged file", async () => {
		writeConfig("{");

		const stuck = await fibx("config", "list");
		expect(stuck.exitCode).toBe(1);
		expect(stuck.stderr).toContain("fibx config reset-rpc");

		expect((await fibx("config", "reset-rpc")).exitCode).toBe(0);
		expect((await fibx("config", "list")).exitCode).toBe(0);
	});
});
