// Starts the built bundle the way a user does, on whatever Node runs this.
//
// A bundle can build cleanly and still crash on start — a sibling project
// shipped one. `--version` alone is not enough here: esbuild inlines every
// dynamic import as a lazy initialiser, so a command's modules, and the MCP
// server's, are only evaluated when they run. So this runs one of each kind.
//
// Nothing here needs the network or a wallet, and none of it may find one: these
// commands trade, send and log out. So the environment is built from nothing, with
// only a throwaway home directory in it. A copy of the real one with HOME replaced
// is not enough: on Linux, env-paths takes XDG_CONFIG_HOME first.

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BIN = "dist/index.js";
const { version } = JSON.parse(readFileSync("package.json", "utf-8"));
const home = mkdtempSync(join(tmpdir(), "fibx-smoke-"));
const env = {
	PATH: process.env.PATH,
	HOME: home,
	// The same on Windows.
	USERPROFILE: home,
	APPDATA: home,
	LOCALAPPDATA: home,
};

function fail(message) {
	rmSync(home, { recursive: true, force: true });
	console.error(`smoke: ${message}`);
	process.exit(1);
}

/** Runs the CLI, and stops unless it exits as expected and prints `says`. */
function check(args, { exit = 0, says, input }) {
	const run = spawnSync(process.execPath, [BIN, ...args], {
		env,
		input,
		encoding: "utf-8",
		timeout: 30_000,
	});
	const line = `fibx ${args.join(" ")}`;
	if (run.status !== exit) fail(`${line} exited ${run.status}, not ${exit}\n${run.stderr}`);
	if (!run.stdout.includes(says)) fail(`${line} did not print ${says}:\n${run.stdout}`);
}

// A key everybody has (Anvil's second account).
const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const ADDRESS = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

const CHECKS = [
	[["--version"], { says: version }],
	[["trade", "--help"], { says: "--min-received" }],
	[["quote", "1", "ETH", "--json"], { exit: 2, says: '"VALIDATION_ERROR"' }],
	[["trade", "1", "ETH", "USDC", "--json"], { exit: 1, says: '"NOT_AUTHENTICATED"' }],
	[["send", "1", ADDRESS, "--json"], { exit: 1, says: '"NOT_AUTHENTICATED"' }],
	[["aave", "supply", "1", "ETH", "--json"], { exit: 1, says: '"NOT_AUTHENTICATED"' }],
	[["auth", "import", "--stdin", "--json"], { input: KEY, says: ADDRESS }],
	[["wallets", "--json"], { says: '"private-key"' }],
	[["auth", "logout", "--json"], { exit: 1, says: '"CONFIRMATION_REQUIRED"' }],
	[["auth", "logout", "--yes", "--json"], { says: '"ok": true' }],
	[["policy", "set", "base.dailyValue", "0.05", "--json"], { says: '"ok": true' }],
	[["policy", "show"], { says: "base.dailyValue" }],
	[["config", "list", "--json"], { says: '"rpcUrls"' }],
	[["history", "--json"], { says: '"count": 0' }],
	[["completion", "bash"], { says: "complete -F" }],
];
for (const [args, expected] of CHECKS) check(args, expected);
console.log(`smoke: ${CHECKS.length} commands of fibx ${version} on Node ${process.versions.node}`);

// The stdio server exits on its own once stdin closes; the timer only bounds
// a server that does not, so a hang fails the job instead of eating it.
const server = spawn(process.execPath, [BIN, "mcp-start"], {
	env,
	stdio: ["pipe", "pipe", "pipe"],
});
const timer = setTimeout(() => {
	server.kill("SIGKILL");
	fail("mcp-start did not exit within 30s of stdin closing");
}, 30_000);

let stdout = "";
let stderr = "";
server.stdout.on("data", (chunk) => (stdout += chunk));
server.stderr.on("data", (chunk) => (stderr += chunk));

const request = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
const messages = [
	request(1, "initialize", {
		protocolVersion: "2025-06-18",
		capabilities: {},
		clientInfo: { name: "fibx-smoke", version: "0" },
	}),
	{ jsonrpc: "2.0", method: "notifications/initialized" },
	request(2, "tools/list"),
	request(3, "resources/read", { uri: "ui://fibx/app.html" }),
	request(4, "tools/call", { name: "get_policy", arguments: {} }),
];
server.stdin.write(messages.map((m) => JSON.stringify(m)).join("\n") + "\n");

// Closing stdin cancels what is still running, so it waits for the last answer.
server.stdout.on("data", () => {
	if (stdout.includes('"id":4')) server.stdin.end();
});

server.on("close", (code) => {
	clearTimeout(timer);
	if (code !== 0) fail(`mcp-start exited ${code}\n${stderr}`);

	const replies = stdout
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
	const result = (id) => replies.find((reply) => reply.id === id)?.result;

	if (result(1)?.serverInfo?.version !== version) {
		fail(`initialize did not report version ${version}: ${stdout.slice(0, 500)}`);
	}
	const tools = result(2)?.tools ?? [];
	if (tools.length === 0) fail("tools/list returned no tools");
	if (!result(3)?.contents?.[0]?.text?.includes("data-fibx-app")) {
		fail("resources/read did not return the app");
	}
	if (!result(4)?.content?.[0]?.text?.includes("base.dailyValue")) {
		fail(`get_policy did not return the policy: ${JSON.stringify(result(4))}`);
	}

	rmSync(home, { recursive: true, force: true });
	console.log(`smoke: mcp-start listed ${tools.length} tools and served the app`);
});
