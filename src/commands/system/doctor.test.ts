import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { paths } from "../../lib/config.js";
import { withFileLock } from "../../lib/files.js";
import { SUPPORTED_CHAINS } from "../../services/chain/constants.js";
import { configService } from "../../services/config/config.js";
import { savePolicy } from "../../services/policy/store.js";
import { fibx, fibxJson } from "../../testing/cli.js";
import { FakeNetwork } from "../../testing/network.js";
import {
	HASHED_KEY,
	importTestKey,
	PASSPHRASE,
	resetMachine,
	WALLET,
	WALLET_KEY,
} from "../../testing/wallet.js";

const FIBROUS = ["api.fibrous.finance", "graph.fibrous.finance"];
const ENDPOINTS = Object.values(SUPPORTED_CHAINS).flatMap(({ rpcUrls }) =>
	rpcUrls.map((url) => new URL(url).host)
);
const RPC_KEY = "a1B2c3D4e5F6a7B8c9D0e1F2a3B4c5D6";

let network: FakeNetwork;
/** What npm says the latest release is. */
let latest: string;

beforeEach(() => {
	resetMachine();
	importTestKey();
	network = new FakeNetwork().install();
	latest = "9.9.9";
	const { fetch } = globalThis;
	vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
		const { host } = new URL(input instanceof Request ? input.url : input);
		if (host !== "registry.npmjs.org") return fetch(input, init);
		return network.down.has(host)
			? Promise.reject(new TypeError("fetch failed"))
			: Promise.resolve(Response.json({ name: "fibx", version: latest }));
	});
	// The config directory is in the home directory, as it is on a real machine.
	vi.stubEnv("HOME", dirname(paths.config));
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

const damage = (file: string, content: string) => {
	mkdirSync(paths.config, { recursive: true });
	writeFileSync(join(paths.config, file), content, { mode: 0o644 });
};

type Checks = Record<string, { status: string; detail: string }>;

async function examine() {
	const { data, stdout, exitCode } = await fibxJson("doctor");
	const checks = data.checks as { name: string; status: string; detail: string }[];
	const byName: Checks = Object.fromEntries(checks.map(({ name, ...check }) => [name, check]));
	return { byName, ok: data.ok, stdout, exitCode };
}

describe("fibx doctor", () => {
	it("finds nothing wrong with a machine that works", async () => {
		savePolicy({ maxValue: { base: "1" } });

		const { byName, ok, exitCode } = await examine();

		expect(new Set(Object.values(byName).map(({ status }) => status))).toEqual(new Set(["ok"]));
		expect(ok).toBe(true);
		expect(exitCode).toBe(0);
	});

	// This is what people paste into a public issue when nothing works.
	it("tells nobody whose machine it is, even when everything is broken", async () => {
		configService.setRpcUrl("base", `https://user:${RPC_KEY}@rpc.example/v2/${RPC_KEY}`);
		damage("session.json", `{"walletAddress":"${WALLET}","privateKey":"${WALLET_KEY}"`);
		damage("policy.json", `{"allowedRecipients":{"base":["${WALLET}"]}`);
		damage("activity.jsonl", `{"from":"${WALLET}"\n`);
		damage("walletconnect.json", "{}"); // left over, and open to others
		for (const host of [...FIBROUS, ...ENDPOINTS, "rpc.example", "registry.npmjs.org"]) {
			network.down.add(host);
		}

		const { byName, ok, stdout, exitCode } = await examine();

		const { version, ...rest } = byName;
		expect(version).toMatchObject({ status: "warn" }); // it stops nothing
		expect(Object.entries(rest).filter(([, { status }]) => status !== "fail")).toEqual([]);
		expect(ok).toBe(false);
		expect(exitCode).toBe(1);

		const { stdout: plain } = await fibx("doctor");
		for (const printed of [stdout, plain]) {
			expect(printed.toLowerCase()).not.toContain(WALLET.slice(2, 12).toLowerCase());
			expect(printed).not.toContain(WALLET_KEY.slice(2, 12));
			expect(printed).not.toContain(RPC_KEY);
			expect(printed).not.toContain(homedir());
			expect(printed).toContain("rpc.example does not answer");
		}
	});

	it("keeps the home directory out of what a damaged configuration says", async () => {
		damage("config.json", "{");

		const { byName, stdout, exitCode } = await examine();

		expect(byName["rpc base"]).toEqual({
			status: "fail",
			detail: expect.stringContaining("~/config/config.json"),
		});
		expect(stdout).not.toContain(homedir());
		expect(exitCode).toBe(1);
	});

	it("finds a policy that is damaged", async () => {
		damage("policy.json", "{");
		chmodSync(join(paths.config, "policy.json"), 0o600);

		const { byName, exitCode } = await examine();

		expect(byName.policy).toEqual({
			status: "fail",
			detail: "The file is damaged, so nothing is signed.",
		});
		expect(exitCode).toBe(1);
	});

	it.each(["2026-01-01", "next year"])("finds a policy that expired: %s", async (expiry) => {
		savePolicy({ expiry });

		const { byName, exitCode } = await examine();

		expect(byName.policy).toMatchObject({
			status: "fail",
			detail: expect.stringContaining(expiry),
		});
		expect(exitCode).toBe(1);
	});

	it.skipIf(process.platform === "win32")("finds a file that others can read", async () => {
		// No pairing is in use, so nothing opens this one and closes it to others.
		damage("walletconnect.json", "{}");

		const { byName, exitCode } = await examine();

		expect(byName.files).toMatchObject({
			status: "fail",
			detail: expect.stringMatching(/can read walletconnect\.json in .*chmod 600/),
		});
		expect(exitCode).toBe(1);
	});

	// 0.9 and 0.10 left them like this. Everybody who upgraded saw a failure.
	it.skipIf(process.platform === "win32")(
		"closes the files in use, and says no more",
		async () => {
			savePolicy({ maxValue: { base: "1" } });
			configService.setRpcUrl("base", `https://base.example/${RPC_KEY}`);
			const files = ["session.json", "encryption-key", "policy.json", "config.json"].map(
				(name) => join(paths.config, name)
			);
			for (const file of files) chmodSync(file, 0o644);

			const { byName } = await examine();

			expect(byName.files).toMatchObject({ status: "ok" });
			expect(files.map((file) => statSync(file).mode & 0o777)).toEqual(
				files.map(() => 0o600)
			);
		}
	);

	// Saved anew, it is lost to an older version that somebody goes back to, or
	// that an MCP client still runs. A look at the machine is no reason for that.
	it("changes nothing about a key that an older version saved", async () => {
		vi.stubEnv("FIBX_SESSION_SECRET", PASSPHRASE);
		importTestKey({ privateKey: undefined, encryptedPrivateKey: HASHED_KEY });
		const file = join(paths.config, "session.json");
		const before = readFileSync(file, "utf-8");

		const { byName } = await examine();

		expect(byName.session).toEqual({ status: "ok", detail: "private-key" });
		// It would follow in the background, under this lock.
		await withFileLock(file, () => {});
		expect(readFileSync(file, "utf-8")).toBe(before);
	});

	/**
	 * A wallet ends its sessions after a week, or when its owner says so. The next
	 * trade then failed, and this said that all was well.
	 */
	describe("with a wallet over WalletConnect", () => {
		const inSeconds = (days: number) => Math.floor(Date.now() / 1000) + days * 86_400;
		/** The SDK's own file, as version 2.24 writes it. */
		const remember = (...sessions: object[]) =>
			writeFileSync(
				join(paths.config, "walletconnect.json"),
				JSON.stringify({
					"wc@2:core:0.3//keychain": { "topic-1": "5ec2e7" },
					"wc@2:client:0.3//session": sessions,
				}),
				{ mode: 0o600 }
			);
		beforeEach(() =>
			importTestKey({
				type: "walletconnect",
				privateKey: undefined,
				wcTopic: "topic-1",
			})
		);

		it("finds nothing wrong while the two are connected", async () => {
			remember({ topic: "topic-1", expiry: inSeconds(6), namespaces: {} });

			const { byName, exitCode } = await examine();

			expect(byName.session).toEqual({ status: "ok", detail: "walletconnect" });
			expect(exitCode).toBe(0);
		});

		it.each<[string, () => void]>([
			["the file is gone", () => {}],
			["the wallet ended it", () => remember()],
			["only another one is left", () => remember({ topic: "b", expiry: inSeconds(6) })],
			["it has expired", () => remember({ topic: "topic-1", expiry: inSeconds(-1) })],
			["the file is damaged", () => damage("walletconnect.json", "{")],
		])("fails when %s, and says what to do", async (_what, change) => {
			change();

			const { byName, exitCode } = await examine();

			expect(byName.session).toEqual({
				status: "fail",
				detail: "The wallet is no longer connected. Run `fibx auth connect`.",
			});
			expect(exitCode).toBe(1);
		});
	});

	// An imported key that nothing limits is worth a word and breaks nothing.
	it.each([
		["no policy for an imported key", "policy", () => savePolicy({})],
		["no session", "session", resetMachine],
		["a newer release", "version", () => (latest = "10.0.0")],
		[
			"one endpoint of three that is dead",
			"rpc base",
			() => network.down.add("mainnet.base.org"),
		],
	])("exits 0 for %s, with a warning", async (_what, name, change) => {
		savePolicy({ maxValue: { base: "1" } });
		change();

		const { byName, ok, exitCode } = await examine();

		expect(byName[name]).toMatchObject({ status: "warn" });
		expect(ok).toBe(true);
		expect(exitCode).toBe(0);
	});

	it("says which endpoint is dead and which are in use", async () => {
		network.down.add("mainnet.base.org");

		const { byName } = await examine();

		expect(byName["rpc base"]!.detail).toMatch(
			/^mainnet\.base\.org does not answer\. In use: base\.drpc\.org \d+ ms, base-rpc/
		);
	});

	it("fails for an endpoint that serves another chain, or is far behind", async () => {
		configService.setRpcUrl("base", "https://rpc.example/");
		network.hosts.set("rpc.example", "monad");
		configService.setRpcUrl("monad", "https://old.example/");
		network.hosts.set("old.example", "monad");
		network.on("eth_getBlockByNumber", (_params, chain, next) => ({
			...(next() as object),
			...(chain === "monad" ? { timestamp: "0x1" } : {}),
		}));

		const { byName, exitCode } = await examine();

		expect(byName["rpc base"]).toEqual({
			status: "fail",
			detail: "rpc.example serves chain 143",
		});
		expect(byName["rpc monad"]).toMatchObject({
			status: "fail",
			detail: expect.stringMatching(/^old\.example is \d+ seconds behind$/),
		});
		expect(exitCode).toBe(1);
	});

	it.each([
		["http://rpc.example/", "warn", /^rpc\.example is asked over plain http.*In use: rpc/],
		["http://localhost:8545/", "ok", /^localhost:8545 \d+ ms$/],
	])("has its say about %s, which an older version saved", async (url, status, said) => {
		configService.setRpcUrl("base", url);
		network.hosts.set(new URL(url).host, "base");

		const { byName, exitCode } = await examine();

		expect(byName["rpc base"]).toEqual({ status, detail: expect.stringMatching(said) });
		expect(exitCode).toBe(0);
	});

	// The report was out, and the shell did not come back for a minute: viem
	// went on asking an endpoint that never answers.
	it("leaves nothing running after an endpoint that hangs", async () => {
		const { fetch } = globalThis;
		let open = 0;
		vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
			const { host } = new URL(input instanceof Request ? input.url : input);
			if (host !== "mainnet.base.org") return fetch(input, init);
			open += 1;
			return new Promise((_resolve, reject) => {
				init!.signal!.addEventListener("abort", () => {
					open -= 1;
					reject(init!.signal!.reason as Error);
				});
			});
		});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

		const examined = examine();
		await vi.waitFor(() => expect(open).toBeGreaterThan(0));
		await vi.advanceTimersByTimeAsync(9_000);
		const { byName } = await examined;

		expect(byName["rpc base"]!.detail).toContain("mainnet.base.org does not answer");
		await vi.advanceTimersByTimeAsync(5_000);
		expect(open).toBe(0);
	});
});

describe("which release is newer", () => {
	it.each([
		["9.9.9", "ok"],
		["9.9.10", "warn"],
		["10.0.0", "warn"],
		["9.10.0", "warn"],
		// Compared as text, this one is newer.
		["9.10.0-beta.1", "warn"],
		["9.8.10", "ok"],
		["0.10.2", "ok"],
		["not a version\x1b[2J", "warn"],
	])("%s against 9.9.9", async (release, status) => {
		latest = release;

		const { byName, stdout } = await examine();

		expect(byName.version).toMatchObject({ status });
		expect(stdout).not.toContain("not a version");
	});
});
