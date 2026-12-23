import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createPublicClient, http } from "viem";
import { z } from "zod";
import { paths } from "../lib/config.js";
import { explainError } from "../lib/explain-error.js";
import { fetchJson } from "../lib/fetch.js";
import { activityPath, readActivity } from "./activity/log.js";
import { decryptPrivateKey } from "./auth/crypto.js";
import { holdsImportedKey, isSessionExpired, loadSession } from "./auth/session.js";
import { CHAIN_NAMES, getChainConfig, type ChainConfig } from "./chain/constants.js";
import { isPrivateRpc } from "./config/rpc-url.js";
import { checkHealth } from "./fibrous/health.js";
import { readPolicyReport } from "./policy/report.js";

/**
 * "warn" is worth knowing and stops nothing; "fail" is why something does not
 * work. Neither ever names an address, a key or a full URL: this output is made
 * to be pasted into a public issue.
 */
export interface Check {
	name: string;
	status: "ok" | "warn" | "fail";
	detail: string;
}

type Finding = Pick<Check, "status" | "detail">;

const ok = (detail: string): Finding => ({ status: "ok", detail });
const warn = (detail: string): Finding => ({ status: "warn", detail });
const fail = (detail: string): Finding => ({ status: "fail", detail });

/** Paths without the home directory: its last part is usually someone's name. */
export function withoutHome(text: string): string {
	const home = homedir();
	// In a container it can be "/", which is in every path.
	return home.length > 1 ? text.replaceAll(home, "~") : text;
}

export async function runChecks(version: string): Promise<Check[]> {
	const checks: [name: string, work: () => Finding | Promise<Finding>][] = [
		["version", () => checkVersion(version)],
		["session", checkSession],
		["policy", checkPolicy],
		["activity log", checkActivity],
		...CHAIN_NAMES.map((name): [string, () => Promise<Finding>] => [
			`rpc ${name}`,
			() => checkRpc(getChainConfig(name)),
		]),
		...CHAIN_NAMES.map((name): [string, () => Promise<Finding>] => [
			`fibrous ${name}`,
			() => checkFibrous(getChainConfig(name)),
		]),
		// Last, because reading them closes the ones that an older version left open.
		["files", checkFiles],
	];
	return Promise.all(
		checks.map(async ([name, work]) => {
			try {
				return { name, ...(await work()) };
			} catch (error) {
				return { name, ...fail(withoutHome(explainError(error).message)) };
			}
		})
	);
}

const releaseSchema = z.object({ version: z.string().regex(/^\d+\.\d+\.\d+[\w.+-]*$/) });

/** True when `a` is an earlier release than `b`. Pre-release tags are not compared. */
function isOlder(a: string, b: string): boolean {
	const [left, right] = [a, b].map((v) => v.split("-")[0]!.split(".").map(Number));
	for (const i of [0, 1, 2]) {
		const difference = (left![i] ?? 0) - (right![i] ?? 0);
		if (difference !== 0) return difference < 0;
	}
	return false;
}

async function checkVersion(version: string): Promise<Finding> {
	let latest: string;
	try {
		const body = await fetchJson("https://registry.npmjs.org/fibx/latest", {
			timeoutMs: 5_000,
			retries: 0,
		});
		latest = releaseSchema.parse(body).version;
	} catch {
		return warn(`${version}. Could not ask npm whether there is a newer one.`);
	}
	return isOlder(version, latest)
		? warn(
				`${version}, and ${latest} is out. Update with \`npm install -g fibx@latest\`, then restart your MCP client.`
			)
		: ok(`${version}, the latest release`);
}

const PRIVATE_FILES = [
	"session.json",
	"encryption-key",
	"policy.json",
	"config.json",
	"walletconnect.json",
	"activity.jsonl",
];

function checkFiles(): Finding {
	const where = withoutHome(paths.config);
	// Windows keeps no such bits; the profile directory is what protects them.
	if (process.platform === "win32") return ok(where);

	const exposed = PRIVATE_FILES.filter((name) => {
		const stats = statSync(join(paths.config, name), { throwIfNoEntry: false });
		return stats !== undefined && (stats.mode & 0o077) !== 0;
	});
	return exposed.length === 0
		? ok(where)
		: fail(
				`Other users of this machine can read ${exposed.join(", ")} in ${where}. Run \`chmod 600\` on them.`
			);
}

function checkSession(): Finding {
	const session = loadSession();
	if (!session) return warn("None. Run `fibx auth setup` to choose how FibX signs.");
	if (isSessionExpired(session)) {
		return fail(
			session.type === "walletconnect"
				? "The wallet is no longer connected. Run `fibx auth connect`."
				: "The Privy session has expired. Run `fibx auth login <email>`."
		);
	}
	if (session.type === "private-key") {
		const { encryptedPrivateKey, privateKey } = session;
		if (!encryptedPrivateKey && !privateKey) {
			return fail("The session has no private key. Run `fibx auth import`.");
		}
		// Throws when the key on disk cannot be decrypted any more. Not getPrivateKey,
		// which also saves it anew, in a form that an older version cannot read.
		if (encryptedPrivateKey) decryptPrivateKey(encryptedPrivateKey);
	}
	return ok(session.type);
}

function checkPolicy(): Finding {
	const report = readPolicyReport();
	if (report.state === "unreadable") return fail("The file is damaged, so nothing is signed.");
	if (report.state === "absent") {
		return holdsImportedKey()
			? warn("None, and nothing else limits an imported key. See `fibx policy set --help`.")
			: ok("none");
	}
	const { expiry } = report.rules;
	if (expiry !== undefined && !(Date.parse(expiry) > Date.now())) {
		return fail(`Expired on ${expiry}, so nothing is signed.`);
	}
	return ok(`${report.lines.length} ${report.lines.length === 1 ? "rule" : "rules"}`);
}

function checkActivity(): Finding {
	try {
		return ok(`${readActivity().length} transactions`);
	} catch {
		return fail(
			`${withoutHome(activityPath())} is damaged, so nothing that a 24-hour limit counts is signed. Move it aside.`
		);
	}
}

const PROBE_MS = 8_000;
/** Blocks come every one or two seconds on these chains. */
const STALE_SECONDS = 60;

async function checkRpc(chain: ChainConfig): Promise<Finding> {
	const probes = await Promise.all(
		chain.rpcUrls.map(async (url) => {
			const { host } = new URL(url);
			// One try, and nothing left running: a retry against an endpoint that
			// hangs would keep the process alive long after the report is out.
			const client = createPublicClient({
				transport: http(url, { timeout: PROBE_MS, retryCount: 0 }),
			});
			const started = performance.now();
			try {
				const [id, block] = await Promise.all([client.getChainId(), client.getBlock()]);
				const age = Date.now() / 1000 - Number(block.timestamp);
				const ms = Math.round(performance.now() - started);
				if (id !== chain.id) return { host, problem: `${host} serves chain ${id}` };
				if (age > STALE_SECONDS) {
					return { host, problem: `${host} is ${Math.round(age)} seconds behind` };
				}
				// `config set-rpc` takes no such endpoint. Through 0.10 it did.
				if (!isPrivateRpc(new URL(url))) {
					const problem = `${host} is asked over plain http, where anyone on the way can answer for it`;
					return { host, ms, problem };
				}
				return { host, ms };
			} catch {
				return { host, problem: `${host} does not answer` };
			}
		})
	);
	const working = probes.flatMap((p) => ("ms" in p ? [`${p.host} ${p.ms} ms`] : []));
	const problems = probes.flatMap((p) => ("problem" in p ? [p.problem] : []));
	if (working.length === 0) return fail(problems.join(", "));
	return problems.length === 0
		? ok(working.join(", "))
		: warn(`${problems.join(", ")}. In use: ${working.join(", ")}`);
}

async function checkFibrous(chain: ChainConfig): Promise<Finding> {
	return (await checkHealth(chain)) === null
		? fail("The API does not answer: no quotes and no swaps.")
		: ok("healthy");
}
