import { spawn } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseEther, type Hash } from "viem";
import { paths } from "../../lib/config.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { FakeNetwork } from "../../testing/network.js";
import { FRIEND, importFreshKey, resetMachine, WALLET } from "../../testing/wallet.js";
import { activityPath, readActivity, recordActivity } from "../activity/log.js";
import { requireSession } from "../auth/session.js";
import { getChainConfig, SUPPORTED_CHAINS } from "../chain/constants.js";
import { encodeApprove, encodeDeposit } from "../chain/erc20.js";
import { assertAllowed, signWithinPolicy } from "./enforce.js";
import { policyPath, savePolicy } from "./store.js";
import type { PolicyTransaction } from "./types.js";

const HASH: Hash = `0x${"a".repeat(64)}`;
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const { routerAddress, wrappedNativeAddress } = SUPPORTED_CHAINS.base;

const pay = (coins: string): PolicyTransaction => ({
	chain: "base",
	from: WALLET,
	to: FRIEND,
	value: parseEther(coins),
});
const wrap = (coins: string) => ({
	...pay(coins),
	to: wrappedNativeAddress,
	data: encodeDeposit(),
});
const revoke = (): PolicyTransaction => ({
	chain: "base",
	from: WALLET,
	to: USDC,
	value: 0n,
	data: encodeApprove(routerAddress, 0n),
});

const refusal = (rule: string) => ({ code: ErrorCode.POLICY_BLOCKED, details: { rule } });
const rejection = new FibxError(ErrorCode.WALLET_REJECTED, "Wallet rejected the request.");
const silence = new FibxError(ErrorCode.TX_UNCONFIRMED, "The wallet did not answer in time.");

/** The wallet. Signs, unless a test says otherwise. */
const wallet = vi.fn<() => Promise<Hash>>();
const signing = {
	sign: wallet,
	hashOf: (hash: Hash) => hash,
	provesUnsigned: (error: unknown) => error !== silence,
};
const sign = (tx: PolicyTransaction) => signWithinPolicy(tx, signing);

beforeEach(() => {
	resetMachine();
	wallet.mockReset().mockResolvedValue(HASH);
});

describe("the gate in front of every signature", () => {
	it("signs what nothing forbids, and keeps a record of it", async () => {
		await expect(sign(pay("0.1"))).resolves.toBe(HASH);

		expect(readActivity()).toEqual([
			expect.objectContaining({ kind: "send", recipient: FRIEND, spends: true, hash: HASH }),
		]);
	});

	it("does not bother the wallet with what the policy refuses", async () => {
		savePolicy({ maxValue: { base: "0.05" } });

		const attempt = sign(pay("0.1"));

		await expect(attempt).rejects.toMatchObject(refusal("maxValue"));
		await expect(attempt).rejects.toThrow(/0\.05 allowed.*fibx policy show/);
		expect(wallet).not.toHaveBeenCalled();
		expect(readActivity()).toEqual([]);
	});

	// Half an edit must not read as no limit, and the user has to find the file.
	it("signs nothing while the policy cannot be read, and names the file", async () => {
		mkdirSync(paths.config, { recursive: true });
		writeFileSync(policyPath(), "{ not json");

		const attempt = sign(pay("0"));

		await expect(attempt).rejects.toMatchObject(refusal("unreadable"));
		await expect(attempt).rejects.toThrow(policyPath());
		expect(wallet).not.toHaveBeenCalled();
	});

	// An MCP server runs for days beside the CLI that edits the policy.
	it("goes by the policy of this moment, not of when it started", async () => {
		await sign(pay("0.1"));
		savePolicy({ maxValue: { base: "0.05" } });

		await expect(sign(pay("0.1"))).rejects.toMatchObject(refusal("maxValue"));
	});

	it("can be asked beforehand without using anything up", () => {
		savePolicy({ dailyValue: { base: "1" } });

		for (let i = 0; i < 3; i++) assertAllowed(pay("0.6"));

		expect(() => assertAllowed(pay("1.1"))).toThrow(
			expect.objectContaining(refusal("dailyValue"))
		);
		expect(readActivity()).toEqual([]);
	});
});

describe("what is left of a 24-hour limit", () => {
	beforeEach(() => savePolicy({ dailyValue: { base: "1" } }));
	afterEach(() => void vi.useRealTimers());

	it("shrinks with every signature", async () => {
		await sign(pay("0.6"));

		await expect(sign(pay("0.6"))).rejects.toMatchObject(refusal("dailyValue"));
		await expect(sign(pay("0.4"))).resolves.toBeDefined();
		await expect(sign(pay("0.000000000000000001"))).rejects.toMatchObject(
			refusal("dailyValue")
		);
	});

	// The coins stay in the wallet, but as WETH the limit no longer holds them.
	it("shrinks with a wrap as well", async () => {
		await sign(wrap("0.6"));

		await expect(sign(pay("0.6"))).rejects.toMatchObject(refusal("dailyValue"));
	});

	// `fibx send` is a new process each time.
	it("is the same after a restart", async () => {
		await sign(pay("0.6"));
		vi.resetModules();
		const restarted = await import("./enforce.js");

		await expect(restarted.signWithinPolicy(pay("0.6"), signing)).rejects.toMatchObject(
			refusal("dailyValue")
		);
		await expect(restarted.signWithinPolicy(pay("0.4"), signing)).resolves.toBeDefined();
	});

	it("comes back a day later, not at midnight", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-23T23:00:00Z") });
		await sign(pay("1"));

		vi.setSystemTime(new Date("2026-12-24T22:59:59Z"));
		await expect(sign(pay("1"))).rejects.toMatchObject(refusal("dailyValue"));
		vi.setSystemTime(new Date("2026-12-24T23:00:00Z"));
		await expect(sign(pay("1"))).resolves.toBeDefined();
	});

	// Someone may take minutes to find their phone, and approve it after all.
	it("is taken while the wallet has yet to answer", async () => {
		let approve = (_hash: Hash) => {};
		wallet.mockReturnValueOnce(new Promise((resolve) => (approve = resolve)));
		const first = sign(pay("0.6"));
		await vi.waitFor(() => expect(wallet).toHaveBeenCalled(), { timeout: 5_000 });

		await expect(sign(pay("0.6"))).rejects.toMatchObject(refusal("dailyValue"));

		approve(HASH);
		await expect(first).resolves.toBe(HASH);
	});

	it("is given back when the wallet says no", async () => {
		wallet.mockRejectedValueOnce(rejection);

		await expect(sign(pay("1"))).rejects.toBe(rejection);

		await expect(sign(pay("1"))).resolves.toBeDefined();
	});

	it("is not given back when nobody knows what became of it", async () => {
		wallet.mockRejectedValueOnce(silence);

		await expect(sign(pay("1"))).rejects.toBe(silence);

		await expect(sign(pay("0.1"))).rejects.toMatchObject(refusal("dailyValue"));
	});
});

describe("the last of a 24-hour limit", () => {
	// The CLI beside an MCP server. Each has a queue of its own, so nothing but
	// the lock around the record stands between them.
	it("goes to one of two signers", async () => {
		const network = new FakeNetwork().install();
		importFreshKey();
		savePolicy({ dailyValue: { base: "1" } });
		const cli = await import("../chain/signer.js");
		vi.resetModules();
		const server = await import("../chain/signer.js");
		expect(server.createSigner).not.toBe(cli.createSigner);

		const outcomes = await Promise.allSettled(
			[cli, server].map(async ({ createSigner }) => {
				const signer = await createSigner(requireSession(), getChainConfig("base"));
				return signer.send({ to: FRIEND, value: parseEther("0.6") });
			})
		);

		expect(outcomes.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
		expect(outcomes.find(({ status }) => status === "rejected")).toMatchObject({
			reason: refusal("dailyValue"),
		});
		expect(network.sent).toHaveLength(1);
	});

	// Whoever waits for the lock then goes by the record.
	it("is on record by the time anyone else can look", async () => {
		savePolicy({ dailyValue: { base: "1" } });
		const signed = sign(pay("0.6"));

		// Between two steps of the same process: nothing can look sooner.
		for (let i = 0; i < 100 && existsSync(`${activityPath()}.lock`); i++) await null;

		expect(readActivity()).toHaveLength(1);
		await signed;
	});

	/**
	 * Checking and recording take no turn in between, so one process cannot get in
	 * its own way, lock or no lock. Two can: these start every round together, for
	 * the only unit there is of a token.
	 */
	it("goes once, whichever process gets there first", async () => {
		const home = mkdtempSync(join(tmpdir(), "fibx-race-"));
		const load = (path: string) =>
			`await import(${JSON.stringify(new URL(path, import.meta.url).href)})`;
		const spender = `
			import { createInterface } from "node:readline";
			const { policyPath, savePolicy } = ${load("./store.ts")};
			const { signWithinPolicy } = ${load("./enforce.ts")};
			const { encodeTransfer } = ${load("../chain/erc20.ts")};
			if (!policyPath().startsWith(${JSON.stringify(home)})) throw new Error("this is not the test's directory");

			const signing = { sign: async () => "${HASH}", hashOf: (hash) => hash, provesUnsigned: () => true };
			const data = encodeTransfer("${FRIEND}", 1n);
			for await (const to of createInterface({ input: process.stdin })) {
				savePolicy({ dailyToken: { base: { [to]: { symbol: "T", decimals: 0, amount: "1" } } } });
				const outcome = await signWithinPolicy({ chain: "base", from: "${WALLET}", to, value: 0n, data }, signing)
					.then(() => "signed", (error) => error.code);
				console.log(outcome);
			}
		`;
		const racers = [0, 1].map(() =>
			spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", spender], {
				// env-paths asks these where the config directory is. Never the real one.
				env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, APPDATA: home },
				cwd: new URL("../../..", import.meta.url),
				stdio: ["pipe", "pipe", "inherit"],
			})
		);
		const answers = racers.map(({ stdout }) =>
			createInterface({ input: stdout })[Symbol.asyncIterator]()
		);
		try {
			for (let round = 1; round <= 60; round++) {
				const token = `0x${`${round}`.padStart(40, "0")}`;
				for (const { stdin } of racers) stdin.write(`${token}\n`);
				const outcomes = await Promise.all(answers.map((lines) => lines.next()));
				expect(outcomes.map(({ value }) => value).sort()).toEqual([
					ErrorCode.POLICY_BLOCKED,
					"signed",
				]);
			}
		} finally {
			for (const racer of racers) racer.kill();
			rmSync(home, { recursive: true, force: true });
		}
	}, 60_000);
});

describe("a damaged record of what was signed", () => {
	const damage = () => {
		recordActivity({ chain: "base", kind: "send", spends: true }, new Date());
		appendFileSync(activityPath(), "oops\n");
	};

	it("stops what a 24-hour limit has to count, and names the file", async () => {
		savePolicy({ dailyValue: { base: "1" } });
		damage();

		const attempt = sign(pay("0.1"));

		await expect(attempt).rejects.toMatchObject(refusal("dailyValue"));
		await expect(attempt).rejects.toThrow(activityPath());
		expect(wallet).not.toHaveBeenCalled();
	});

	it("stops nothing else: not a revocation, not another chain", async () => {
		savePolicy({ dailyValue: { base: "1" } });
		damage();

		await expect(sign(revoke())).resolves.toBeDefined();
		await expect(sign({ ...pay("0.1"), chain: "monad" })).resolves.toBeDefined();
	});

	it("does not matter without such a limit", async () => {
		savePolicy({ maxValue: { base: "1" } });
		damage();

		await expect(sign(pay("0.1"))).resolves.toBeDefined();
	});
});

/** A container with a read-only home. Root writes everywhere, so it sees none of this. */
describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"a config directory that cannot be written to",
	() => {
		const lock = () => chmodSync(paths.config, 0o500);
		afterEach(() => chmodSync(paths.config, 0o700));

		it("still signs where no 24-hour limit counts it", async () => {
			savePolicy({ maxValue: { base: "1" }, dailyValue: { monad: "1" } });
			lock();

			await expect(sign(pay("0.1"))).resolves.toBe(HASH);
			await expect(sign(pay("1.1"))).rejects.toMatchObject(refusal("maxValue"));
		});

		// Unrecorded, it would be unlimited.
		it("signs nothing a 24-hour limit has to count", async () => {
			savePolicy({ dailyValue: { base: "1" } });
			lock();

			await expect(sign(pay("0.1"))).rejects.toMatchObject(refusal("dailyValue"));
			expect(wallet).not.toHaveBeenCalled();
			await expect(sign(revoke())).resolves.toBeDefined();
		});

		// Over WalletConnect the transaction is out by the time its hash is noted.
		// An error in place of the hash would have it sent again.
		it("does not lose the hash when it fills up meanwhile", async () => {
			savePolicy({ dailyValue: { base: "1" } });
			wallet.mockImplementationOnce(async () => {
				chmodSync(activityPath(), 0o400);
				return HASH;
			});

			await expect(sign(pay("0.6"))).resolves.toBe(HASH);

			await expect(sign(pay("0.6"))).rejects.toMatchObject(refusal("dailyValue"));
		});

		it("does not hide what the wallet said when it fills up meanwhile", async () => {
			wallet.mockImplementationOnce(async () => {
				chmodSync(activityPath(), 0o400);
				throw rejection;
			});

			await expect(sign(pay("0.6"))).rejects.toBe(rejection);
		});
	}
);
