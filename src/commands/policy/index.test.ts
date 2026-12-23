import { mkdirSync, writeFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { paths } from "../../lib/config.js";
import { loadPolicy, policyPath, savePolicy } from "../../services/policy/store.js";
import { fibx, fibxJson } from "../../testing/cli.js";
import { FakeNetwork } from "../../testing/network.js";
import { atTerminal, withoutTerminal } from "../../testing/terminal.js";
import { FRIEND, importFreshKey, resetMachine, WALLET } from "../../testing/wallet.js";

const POLICY = { expiry: "2090-01-01", maxValue: { base: "0.05" } };

beforeEach(() => {
	resetMachine();
	new FakeNetwork().install();
	withoutTerminal();
});

function damagePolicy(): void {
	mkdirSync(paths.config, { recursive: true });
	writeFileSync(policyPath(), "{ half an edit");
}

describe("fibx policy show", () => {
	it("lists the rules as they are set, one address to a line", async () => {
		savePolicy({ ...POLICY, allowedRecipients: { base: [FRIEND, WALLET] } });

		const { stdout, exitCode } = await fibx("policy", "show");

		expect(stdout).toMatch(/expiry\s+2090-01-01\n/);
		expect(stdout).toMatch(/base\.maxValue\s+0\.05\n/);
		expect(stdout).toMatch(
			new RegExp(`base\\.allowedRecipients\\s+${FRIEND}\n\\s+${WALLET}\n`)
		);
		expect(exitCode).toBe(0);
	});

	it("says how much of a daily limit is gone", async () => {
		importFreshKey();
		await fibx("policy", "set", "base.dailyValue", "1");
		await fibx("send", "0.3", FRIEND);

		const { stdout } = await fibx("policy", "show");

		expect(stdout).toMatch(/base\.dailyValue\s+1 {2}\(0\.3 used in the last 24 hours\)/);
	});

	// "Nothing is limited" and "nothing will be signed" call for opposite things.
	it("tells no policy from one that cannot be read, and what to do about each", async () => {
		expect((await fibx("policy", "show")).stdout).toMatch(/No signing policy[^]*policy set/);

		damagePolicy();
		const { stdout } = await fibx("policy", "show");
		expect(stdout).toMatch(/nothing will be signed[^]*policy clear/);
		expect(stdout).toContain(policyPath());
		expect((await fibxJson("policy", "show")).data).toMatchObject({ state: "unreadable" });
	});
});

describe("fibx policy set", () => {
	it("sets a rule, also a looser one: a person typed it", async () => {
		savePolicy(POLICY);

		const { stdout, exitCode } = await fibx("policy", "set", "base.maxValue", "5");

		expect(stdout).toContain("Set base.maxValue to 5");
		expect(exitCode).toBe(0);
		expect(loadPolicy()).toMatchObject({ maxValue: { base: "5" } });
	});

	it("answers in JSON with the rules that hold now", async () => {
		const { data } = await fibxJson("policy", "set", "base.maxValue", "5");

		expect(data).toMatchObject({ ok: true, rules: { maxValue: { base: "5" } } });
	});

	it.each([
		["a value that is none", "base.maxValue", "lots"],
		["a rule FibX does not have", "base.maxGas", "1"],
		["an empty list", "allowedChains", ""],
		["a value that is none, for a token", "base.maxToken.USDC", "lots"],
	])("takes %s for a wrong command line, and keeps the policy", async (_what, rule, value) => {
		savePolicy(POLICY);

		const plain = await fibx("policy", "set", rule, value);
		expect(plain.stderr).toContain("VALIDATION_ERROR");
		expect(plain.exitCode).toBe(2);
		const { data, exitCode } = await fibxJson("policy", "set", rule, value);
		expect(data).toMatchObject({ error: true, code: "VALIDATION_ERROR" });
		expect(exitCode).toBe(2);

		expect(loadPolicy()).toEqual(POLICY);
	});

	// Whether that is too many takes the token to tell.
	it("fails on more decimals than the token has", async () => {
		const { data, exitCode } = await fibxJson(
			"policy",
			"set",
			"base.maxToken.USDC",
			"1.0000001"
		);

		expect(data).toMatchObject({ error: true, code: "VALIDATION_ERROR" });
		expect(exitCode).toBe(1);
		expect(loadPolicy()).toBeNull();
	});
});

describe("fibx policy clear <rule>", () => {
	it("removes that rule and nothing else, without a question", async () => {
		savePolicy(POLICY);

		const { stdout, exitCode } = await fibx("policy", "clear", "expiry");

		expect(stdout).toContain("Removed expiry");
		expect(exitCode).toBe(0);
		expect(loadPolicy()).toEqual({ maxValue: { base: "0.05" } });
	});

	// A script that clears a rule to be sure of it has not failed.
	it("succeeds when the rule was not set, and says so", async () => {
		savePolicy(POLICY);

		const { stdout, exitCode } = await fibx("policy", "clear", "maxSlippage");

		expect(stdout).toContain("maxSlippage is not set");
		expect(exitCode).toBe(0);
		expect((await fibxJson("policy", "clear", "maxSlippage")).data).toMatchObject({
			ok: true,
			changed: false,
		});
	});

	it("takes a rule FibX does not have for a wrong command line", async () => {
		const { data, exitCode } = await fibxJson("policy", "clear", "base.maxGas");

		expect(data).toMatchObject({ error: true, code: "VALIDATION_ERROR" });
		expect(exitCode).toBe(2);
	});
});

/**
 * One word short of `clear expiry`, without a way back, and for an imported key
 * the end of every limit there is.
 */
describe("fibx policy clear", () => {
	const QUESTION = "Remove the whole signing policy?";
	beforeEach(() => savePolicy(POLICY));

	it("shows what is about to go, and removes it on a yes", async () => {
		const person = atTerminal();

		const running = fibx("policy", "clear");
		await person.reads("base.maxValue");
		await person.answers(QUESTION, "y\r");

		expect((await running).exitCode).toBe(0);
		expect(loadPolicy()).toBeNull();
	});

	// Answered, and the answer was no. That is not a failure.
	it("takes Enter alone for a no, and exits 0", async () => {
		const person = atTerminal();

		const running = fibx("policy", "clear");
		await person.answers(QUESTION, "\r");
		const { stdout, exitCode } = await running;

		expect(stdout).toContain("Nothing was removed.");
		expect(exitCode).toBe(0);
		expect(loadPolicy()).toEqual(POLICY);
	});

	// An agent's shell is often a terminal too. It got the question on stdout,
	// ahead of the JSON, and after a no it got no JSON at all.
	it.each([
		["y\r", { ok: true, changed: true }],
		["\r", { ok: true, changed: false }],
		["\x03", { error: true, code: "CANCELLED" }],
	])("keeps stdout to one JSON document whatever is pressed: %j", async (keys, answer) => {
		const person = atTerminal();

		const running = fibxJson("policy", "clear");
		await person.answers(QUESTION, keys);

		expect((await running).data).toMatchObject(answer);
	});

	it("asks nothing with --yes, terminal or not", async () => {
		expect((await fibx("policy", "clear", "--yes")).exitCode).toBe(0);
		expect(loadPolicy()).toBeNull();

		savePolicy(POLICY);
		atTerminal();
		const { stdout, stderr } = await fibx("policy", "clear", "--yes");
		expect(stdout + stderr).not.toContain(QUESTION);
		expect(loadPolicy()).toBeNull();
	});

	it("refuses where nobody can be asked, and names the flag", async () => {
		const { stderr, exitCode } = await fibx("policy", "clear");

		expect(stderr).toMatch(/CONFIRMATION_REQUIRED.*--yes/);
		expect(exitCode).toBe(1);
		expect(loadPolicy()).toEqual(POLICY);
	});

	// `yes | fibx policy clear`: the question would be drawn on a terminal and
	// then wait on a pipe that has no keys to press.
	it("refuses when only its output is a terminal", async () => {
		withoutTerminal("y\n");
		process.stdout.isTTY = true;

		const { exitCode } = await fibx("policy", "clear");

		expect(exitCode).toBe(1);
		expect(loadPolicy()).toEqual(POLICY);
	});

	// `fibx policy clear 2>/dev/null`. The question goes to stderr, so it waited
	// for the answer to one that nobody had seen.
	it("refuses when the question would not be seen", async () => {
		atTerminal();
		process.stderr.isTTY = false;

		const { data, exitCode } = await fibxJson("policy", "clear");

		expect(data).toMatchObject({ error: true, code: "CONFIRMATION_REQUIRED" });
		expect(exitCode).toBe(1);
		expect(loadPolicy()).toEqual(POLICY);
	});

	// Everything is refused until the file is dealt with, and this is the way.
	it("removes one that cannot be read, after asking", async () => {
		damagePolicy();
		const person = atTerminal();

		const running = fibx("policy", "clear");
		await person.reads("nothing will be signed");
		await person.answers(QUESTION, "y\r");

		expect((await running).exitCode).toBe(0);
		expect(loadPolicy()).toBeNull();
	});

	// It used to ask, and then report a policy as removed that never was.
	it("has nothing to ask or remove where there is none", async () => {
		resetMachine();

		const { stdout, exitCode } = await fibx("policy", "clear");

		expect(stdout).toContain("No signing policy is set");
		expect(exitCode).toBe(0);
		expect((await fibxJson("policy", "clear", "--yes")).data).toEqual({
			ok: true,
			changed: false,
		});
	});
});
