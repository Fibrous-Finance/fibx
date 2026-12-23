import chalk from "chalk";
import type { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "./cli.js";
import { ErrorCode } from "./lib/errors.js";
import { SUPPORTED_CHAINS } from "./services/chain/constants.js";
import { savePolicy } from "./services/policy/store.js";
import { fibx, fibxJson } from "./testing/cli.js";
import { FakeNetwork } from "./testing/network.js";
import { FakeServer } from "./testing/server.js";
import { FRIEND, importTestKey, resetMachine, WALLET } from "./testing/wallet.js";

const HASH = `0x${"a".repeat(64)}`;

let network: FakeNetwork;

beforeEach(() => {
	resetMachine();
	importTestKey();
	network = new FakeNetwork().install();
	network.hosts.set("rpc.example", "base");
	network.hold("base", "USDC", WALLET, 100_000_000n);
	new FakeServer().install();
});

const words = (line: string) => line.split(" ").filter(Boolean);

function commandsOf(command: Command, path = ""): { path: string; isGroup: boolean }[] {
	return command.commands.flatMap((sub) => {
		const here = `${path} ${sub.name()}`.trim();
		return [{ path: here, isGroup: sub.commands.length > 0 }, ...commandsOf(sub, here)];
	});
}
const COMMANDS = commandsOf(buildProgram("9.9.9"));

const WORKING = [
	"quote 1 ETH USDC",
	"trade 1 ETH USDC",
	"trade 100 USDC DAI --simulate",
	"trade 1 ETH WETH",
	"tokens",
	"balance",
	"portfolio",
	`send 1 ${FRIEND}`,
	`send 1 ${FRIEND} USDC --simulate`,
	"history",
	"approvals",
	"revoke USDC",
	"address",
	"wallets",
	"status",
	"doctor",
	"config list",
	"config get-rpc base",
	"config set-rpc base https://rpc.example/key",
	"config reset-rpc",
	"policy show",
	"policy set base.maxValue 1",
	"policy clear base.maxValue",
	"policy clear --yes",
	"auth login user@example.com",
	"auth verify user@example.com 123456 --yes",
	"auth logout --yes",
];

/** Nothing wrong with the line, as far as that can be told without the token, the wallet or the chain. */
const FAILING: [line: string, code: ErrorCode][] = [
	["quote 1 ETH NOPE", ErrorCode.TOKEN_NOT_SUPPORTED],
	["quote 1.0000001 USDC DAI", ErrorCode.INVALID_AMOUNT],
	["trade 1 ETH ETH", ErrorCode.VALIDATION_ERROR],
	["trade 101 USDC DAI", ErrorCode.INSUFFICIENT_FUNDS],
	[`send 1 ${SUPPORTED_CHAINS.base.routerAddress}`, ErrorCode.INVALID_ADDRESS],
	["revoke ETH", ErrorCode.VALIDATION_ERROR],
	[`tx-status ${HASH}`, ErrorCode.TX_NOT_FOUND],
	["policy clear", ErrorCode.CONFIRMATION_REQUIRED],
	["auth setup", ErrorCode.VALIDATION_ERROR],
	["auth logout", ErrorCode.CONFIRMATION_REQUIRED],
];

const NEEDS_A_WALLET = [
	"trade 1 ETH USDC",
	`send 1 ${FRIEND}`,
	"balance",
	"portfolio",
	"approvals",
	"revoke USDC",
	"address",
	"wallets",
];

/** Scripts and agents read stdout, and nothing else, as JSON. */
describe("--json", () => {
	it.each(WORKING)("prints one document for: %s", async (line) => {
		const { data, exitCode } = await fibxJson(...words(line));

		expect(data).not.toHaveProperty("error");
		expect(exitCode).toBe(0);
	});

	it.each(FAILING)("prints one document for the failure of: %s", async (line, code) => {
		// Or `policy clear` has nothing to ask about, and succeeds.
		savePolicy({ expiry: "2090-01-01" });
		const { data, exitCode } = await fibxJson(...words(line));

		expect(data).toMatchObject({ error: true, code, message: expect.any(String) });
		expect(exitCode).toBe(1);
	});

	// `fibx balance` once printed a hint and exited 0, as if there were nothing
	// to show.
	it.each(NEEDS_A_WALLET)("says that there is no wallet for: %s", async (line) => {
		resetMachine();

		const { data, exitCode } = await fibxJson(...words(line));

		expect(data).toMatchObject({ error: true, code: ErrorCode.NOT_AUTHENTICATED });
		expect(exitCode).toBe(1);
	});

	it.each([
		["tokens", ErrorCode.FIBROUS_ERROR],
		["quote 1 ETH USDC", ErrorCode.FIBROUS_ERROR],
		[`tx-status ${HASH}`, ErrorCode.RPC_ERROR],
	])("says that nobody answered for: %s", async (line, code) => {
		network.down.add("api.fibrous.finance").add("graph.fibrous.finance");
		for (const url of SUPPORTED_CHAINS.base.rpcUrls) network.down.add(new URL(url).host);

		const { data, exitCode } = await fibxJson(...words(line));

		expect(data).toMatchObject({ error: true, code });
		expect(exitCode).toBe(1);
	});

	it("can stand before the command", async () => {
		const { stdout } = await fibx("--json", "tokens", "usdc");

		expect(JSON.parse(stdout)).toMatchObject({ tokens: [{ symbol: "USDC" }] });
	});

	it("has been tried with every command there is", () => {
		const tried = [...WORKING, ...FAILING.map(([line]) => line)];
		const untried = COMMANDS.filter(({ isGroup }) => !isGroup)
			.map(({ path }) => path)
			.filter((path) => !tried.some((line) => `${line} `.startsWith(`${path} `)));

		// Tested with what they are about, or without JSON to print.
		expect(untried.sort()).toEqual([
			"aave",
			"auth connect",
			"auth import",
			"completion",
			"mcp-start",
		]);
	});
});

const MISUSED: [line: string, code: ErrorCode, said: string][] = [
	["quote 1 ETH", ErrorCode.VALIDATION_ERROR, "missing required argument 'to'"],
	["quote 1 ETH USDC DAI", ErrorCode.VALIDATION_ERROR, "too many arguments"],
	["balance --nope", ErrorCode.VALIDATION_ERROR, "unknown option '--nope'"],
	["blance", ErrorCode.VALIDATION_ERROR, "Did you mean balance?"],
	["policy sho", ErrorCode.VALIDATION_ERROR, "Did you mean show?"],
	["completion tcsh", ErrorCode.VALIDATION_ERROR, "bash, zsh, fish"],
	["balance --chain solana", ErrorCode.UNSUPPORTED_CHAIN, "solana"],
	["--chain solana balance", ErrorCode.UNSUPPORTED_CHAIN, "solana"],
	["quote 1,5 ETH USDC", ErrorCode.INVALID_AMOUNT, "write 1.5, not 1,5"],
	["quote 1 ETH USDC --slippage 1,5", ErrorCode.VALIDATION_ERROR, '"1,5"'],
	["quote 1 ETH USDC --slippage", ErrorCode.VALIDATION_ERROR, "argument missing"],
	["quote 1 ETH USDC --slippage 0", ErrorCode.VALIDATION_ERROR, "between 0.01 and 50"],
	["trade 1 ETH USDC --slippage 60", ErrorCode.VALIDATION_ERROR, "between 0.01 and 50"],
	["trade 1 ETH USDC --max-price-impact 101", ErrorCode.VALIDATION_ERROR, "up to 100"],
	["trade 1 ETH USDC --min-received 1,5", ErrorCode.INVALID_AMOUNT, "write 1.5, not 1,5"],
	["trade 0 ETH USDC", ErrorCode.INVALID_AMOUNT, "positive"],
	["trade $5 ETH USDC", ErrorCode.INVALID_AMOUNT, "drop the $"],
	[`send 1e3 ${FRIEND}`, ErrorCode.INVALID_AMOUNT, "plain decimal"],
	["send 1 0x12", ErrorCode.INVALID_ADDRESS, "Invalid EVM address"],
	[`send 1 ${FRIEND.replace("3C44", "3C45")}`, ErrorCode.INVALID_ADDRESS, "checksum"],
	["revoke USDC --spender 0x12", ErrorCode.INVALID_ADDRESS, "Invalid EVM address"],
	["tx-status 0x12", ErrorCode.VALIDATION_ERROR, "64 hexadecimal"],
	["history -n 0", ErrorCode.VALIDATION_ERROR, "above zero"],
	["aave", ErrorCode.VALIDATION_ERROR, "missing required argument 'action'"],
	["aave frobnicate 1 ETH", ErrorCode.VALIDATION_ERROR, "Unknown action: frobnicate"],
	["aave supply", ErrorCode.VALIDATION_ERROR, "fibx aave supply 100 USDC"],
	["aave borrow 1", ErrorCode.VALIDATION_ERROR, "fibx aave borrow 100 USDC"],
	["aave supply 1,5 ETH", ErrorCode.INVALID_AMOUNT, "write 1.5, not 1,5"],
	["aave supply max ETH", ErrorCode.INVALID_AMOUNT, "works for repay and withdraw"],
	["aave supply 1 ETH --chain monad", ErrorCode.UNSUPPORTED_CHAIN, "on Base only"],
	["config get-rpc solana", ErrorCode.UNSUPPORTED_CHAIN, "solana"],
	["config reset-rpc solana", ErrorCode.UNSUPPORTED_CHAIN, "solana"],
	["config set-rpc base rpc.example", ErrorCode.VALIDATION_ERROR, "not a URL"],
	["config set-rpc base http://rpc.example", ErrorCode.VALIDATION_ERROR, "https://"],
	["policy set base.maxvalue 1", ErrorCode.VALIDATION_ERROR, "Unknown rule"],
	["policy set base.maxValue lots", ErrorCode.VALIDATION_ERROR, "not a number"],
	["policy set allowedChains solana", ErrorCode.VALIDATION_ERROR, "Unknown chain"],
	["policy clear base.maxvalue", ErrorCode.VALIDATION_ERROR, "Unknown rule"],
];

/** Exit code 2, so a script can tell its own mistake from a trade that failed. */
describe("a command line that makes no sense", () => {
	it.each(MISUSED)("exits 2 and says why: %s", async (line, _code, said) => {
		const { stdout, stderr, exitCode } = await fibx(...words(line));

		expect(stderr).toContain(said);
		expect(stdout).toBe("");
		expect(exitCode).toBe(2);
	});

	it.each(MISUSED)("says so as JSON too: %s", async (line, code, said) => {
		const { data, exitCode } = await fibxJson(...words(line));

		expect(data).toMatchObject({
			error: true,
			code,
			message: expect.stringContaining(said),
		});
		expect(exitCode).toBe(2);
	});

	it.each(["", "auth", "policy", "config"])(
		"shows what there is after: fibx %s",
		async (line) => {
			const { stdout, stderr, exitCode } = await fibx(...words(line));

			expect(stderr).toContain("Usage: fibx");
			expect(stdout).toBe("");
			expect(exitCode).toBe(2);
			await expect(fibxJson(...words(line))).resolves.toMatchObject({
				data: { error: true, code: ErrorCode.VALIDATION_ERROR },
				exitCode: 2,
			});
		}
	);

	it("asks nothing of the network", async () => {
		for (const [line] of MISUSED) await fibx(...words(line));

		expect(network.requests).toEqual([]);
	});
});

describe("--help", () => {
	it.each(["", ...COMMANDS.map(({ path }) => path)])("explains: fibx %s", async (path) => {
		const { stdout, stderr, exitCode } = await fibx(...words(path), "--help");

		expect(exitCode).toBe(0);
		expect(stderr).toBe("");
		expect(stdout).toMatch(new RegExp(`Usage: fibx ${path.split(" ")[0]}`));
		// They work after every command, and nothing else says so.
		for (const flag of ["--chain <name>", "--json", "--no-color"]) {
			expect(stdout).toContain(flag);
		}
		// Seven lines of logo above the one flag somebody came for.
		expect(stdout.includes("███")).toBe(path === "");
	});

	it("is not needed for the version", async () => {
		await expect(fibx("--version")).resolves.toEqual({
			stdout: "9.9.9\n",
			stderr: "",
			exitCode: 0,
		});
	});
});

describe("a host that answers something else than JSON", () => {
	// A hijacked one, or a hotel's login page. The error quoted it as it was, and
	// this one sets the clipboard.
	it("does not get to drive the terminal", async () => {
		vi.stubGlobal("fetch", () =>
			Promise.resolve(new Response("\x1b]52;c;cm0gLXJmIH4=\x07<html>\nSign in"))
		);

		const { stdout, stderr, exitCode } = await fibx("tokens");

		expect(stderr).toContain("not JSON: ]52;c;cm0gLXJmIH4=<html> Sign in");
		expect(stdout + stderr).not.toContain("\x1b]");
		expect(stdout + stderr).not.toContain("\x07");
		expect(exitCode).toBe(1);
	});
});

describe("what a terminal gets", () => {
	const level = chalk.level;
	const isTTY = process.stdout.isTTY;

	beforeEach(() => {
		chalk.level = 3;
		process.stdout.isTTY = true;
		vi.stubEnv("NO_COLOR", ""); // whoever runs the tests may have it set
	});
	afterEach(() => {
		chalk.level = level;
		process.stdout.isTTY = isTTY;
		vi.unstubAllEnvs();
	});

	const LINES = ["--help", "tokens", "trade 1 ETH USDC", "trade 1 ETH NOPE", "nope"];

	it("is colored, with the explorer as a link", async () => {
		vi.stubEnv("FORCE_COLOR", "3");

		for (const line of LINES) {
			const { stdout, stderr } = await fibx(...words(line));
			expect(stdout + stderr, line).toContain("\x1b[");
		}
		const { stdout } = await fibx("trade", "1", "ETH", "USDC");
		expect(stdout).toContain("\x1b]8;;https://basescan.org/tx/0x");
	});

	it("has no links once it is piped, even when it is told to keep the colors", async () => {
		process.stdout.isTTY = false;

		const { stdout } = await fibx("trade", "1", "ETH", "USDC");

		expect(stdout).toContain("\x1b[");
		expect(stdout).not.toContain("\x1b]8");
	});
});
