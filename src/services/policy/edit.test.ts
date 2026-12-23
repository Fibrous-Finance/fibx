import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { paths } from "../../lib/config.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { withFileLock } from "../../lib/files.js";
import { FakeNetwork } from "../../testing/network.js";
import { FRIEND, resetMachine } from "../../testing/wallet.js";
import { clearRule, setRule, type Permission } from "./edit.js";
import { loadPolicy, policyPath, savePolicy } from "./store.js";

const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const denial = new FibxError(ErrorCode.CONFIRMATION_REQUIRED, "The user did not agree.");

/** Whoever is asked before a model may loosen anything. Says yes unless told otherwise. */
const person = vi.fn<Permission>();
const file = () => readFileSync(policyPath(), "utf-8");

let network: FakeNetwork;

beforeEach(() => {
	resetMachine();
	network = new FakeNetwork().install();
	person.mockReset().mockResolvedValue(undefined);
});

describe("someone at a terminal", () => {
	it("may set, loosen and remove a rule without being asked", async () => {
		await setRule("base.maxValue", "1");
		await setRule("base.maxValue", "2");
		await setRule("maxSlippage", "1");
		expect(loadPolicy()).toEqual({ maxValue: { base: "2" }, maxSlippage: "1" });

		await expect(clearRule("base.maxValue")).resolves.toEqual({ maxSlippage: "1" });
		expect(loadPolicy()).toEqual({ maxSlippage: "1" });
	});

	it("does not undo what was changed elsewhere at the same moment", async () => {
		savePolicy({ maxValue: { base: "1" } });
		const [change] = await withFileLock(policyPath(), async () => {
			const waiting = setRule("base.maxValue", "2");
			await sleep(50);
			savePolicy({ maxValue: { base: "1" }, maxSlippage: "1" });
			return [waiting];
		});
		await change;

		expect(loadPolicy()).toEqual({ maxValue: { base: "2" }, maxSlippage: "1" });
	});

	it("is told when there was nothing to remove", async () => {
		await expect(clearRule("base.maxValue")).resolves.toBeNull();
	});
});

describe("a rule about a token", () => {
	it("holds for the contract the symbol stands for, in its own decimals", async () => {
		await setRule("base.maxToken.usdc", "100.5");

		expect(loadPolicy()).toEqual({
			maxToken: { base: { [USDC]: { symbol: "USDC", decimals: 6, amount: "100.5" } } },
		});
	});

	it("is not made for a token nobody knows", async () => {
		await expect(setRule("base.maxToken.USDCC", "1")).rejects.toMatchObject({
			code: ErrorCode.TOKEN_NOT_SUPPORTED,
		});
		expect(loadPolicy()).toBeNull();
	});

	// A cap keeps its decimals. Set while the list had 8 for USDC, one of 100 let
	// 10,000 through for good, long after the list was right again.
	it("is not made with decimals the token's contract does not have", async () => {
		network.token("base", "USDC").decimals = 8;

		await expect(setRule("base.maxToken.USDC", "100")).rejects.toMatchObject({
			code: ErrorCode.FIBROUS_ERROR,
		});
		expect(loadPolicy()).toBeNull();
	});

	// Getting rid of a limit must not depend on somebody else's server.
	it("can be removed while the token list is down", async () => {
		await setRule("base.maxToken.USDC", "1");
		network.down.add("graph.fibrous.finance");

		await expect(clearRule("base.maxToken.USDC")).resolves.toEqual({});
	});
});

describe("a model", () => {
	beforeEach(() => savePolicy({ maxValue: { base: "1" }, allowedChains: ["base"] }));

	it("may tighten the policy unasked", async () => {
		await setRule("base.maxValue", "0.5", person);
		await setRule("base.maxFee", "0.001", person);
		await setRule("base.allowedRecipients", FRIEND, person);

		expect(person).not.toHaveBeenCalled();
		expect(loadPolicy()).toMatchObject({
			maxValue: { base: "0.5" },
			maxFee: { base: "0.001" },
			allowedRecipients: { base: [FRIEND] },
		});
	});

	it.each<[string, (ask: Permission) => Promise<unknown>, object]>([
		[
			"raising a cap",
			(ask) => setRule("base.maxValue", "2", ask),
			{ maxValue: { base: "2" }, allowedChains: ["base"] },
		],
		[
			"adding to a list",
			(ask) => setRule("allowedChains", "base,monad", ask),
			{ maxValue: { base: "1" }, allowedChains: ["base", "monad"] },
		],
		["removing a rule", (ask) => clearRule("base.maxValue", ask), { allowedChains: ["base"] }],
	])("needs a person for %s", async (_what, edit, loosened) => {
		const before = loadPolicy();

		await edit(person);

		expect(person).toHaveBeenCalledExactlyOnceWith(before, loosened);
		expect(loadPolicy()).toEqual(loosened);
	});

	it("changes nothing when that person says no", async () => {
		const before = file();
		person.mockRejectedValue(denial);

		await expect(setRule("base.maxValue", "2", person)).rejects.toBe(denial);
		await expect(clearRule("allowedChains", person)).rejects.toBe(denial);

		expect(file()).toBe(before);
	});

	it("does not bother anyone with a rule that is not set, or that makes no sense", async () => {
		await expect(clearRule("expiry", person)).resolves.toBeNull();
		await expect(setRule("base.maxValue", "lots", person)).rejects.toThrow(/not a number/);
		await expect(clearRule("base.maxGas", person)).rejects.toThrow(/Unknown rule/);

		expect(person).not.toHaveBeenCalled();
	});

	// Whatever is in the file, it refuses everything, and is the user's to repair.
	it("cannot write over a policy that is unreadable", async () => {
		mkdirSync(paths.config, { recursive: true });
		writeFileSync(policyPath(), "{ half an edit");

		await expect(setRule("base.maxValue", "2", person)).rejects.toMatchObject({
			code: ErrorCode.POLICY_BLOCKED,
		});

		expect(file()).toBe("{ half an edit");
		expect(person).not.toHaveBeenCalled();
	});
});

/** The question can stay on the screen for minutes, and the file is free all that time. */
describe("a policy that changes while the question is open", () => {
	const raced = { code: ErrorCode.CONFIRMATION_REQUIRED };

	it.each<[string, object]>([
		["the very rule was tightened", { maxValue: { base: "0.1" } }],
		// A yes to 2 rather than 1 said nothing about a wallet that may only pay a friend.
		[
			"another rule was added",
			{ maxValue: { base: "1" }, allowedRecipients: { base: [FRIEND] } },
		],
	])("is not loosened when %s", async (_what, tightened) => {
		savePolicy({ maxValue: { base: "1" } });
		person.mockImplementation(async () => savePolicy(tightened));

		await expect(setRule("base.maxValue", "2", person)).rejects.toMatchObject(raced);
		expect(loadPolicy()).toEqual(tightened);

		savePolicy({ maxValue: { base: "1" } });
		await expect(clearRule("base.maxValue", person)).rejects.toMatchObject(raced);
		expect(loadPolicy()).toEqual(tightened);
	});

	it("still takes a change that has become a tighter one", async () => {
		savePolicy({ maxValue: { base: "1" } });
		person.mockImplementation(async () => savePolicy({ maxValue: { base: "5" } }));

		await setRule("base.maxValue", "2", person);

		expect(loadPolicy()).toEqual({ maxValue: { base: "2" } });
	});

	// Nobody is asked about a tightening, so nobody would hear that it turned
	// into the opposite between the look at the file and the write.
	it("is not loosened by what was a tighter value a moment ago", async () => {
		savePolicy({ maxValue: { base: "1" } });
		const [change] = await withFileLock(policyPath(), async () => {
			const waiting = setRule("base.maxValue", "0.5", person);
			await sleep(50);
			savePolicy({ maxValue: { base: "0.1" } });
			return [waiting.catch((error: unknown) => error)];
		});

		await expect(change).resolves.toMatchObject(raced);
		expect(loadPolicy()).toEqual({ maxValue: { base: "0.1" } });
		expect(person).not.toHaveBeenCalled();
	});
});
