import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode, FibxError } from "./errors.js";
import {
	createSpinner,
	formatError,
	formatPercent,
	formatResult,
	formatTable,
	outputError,
} from "./format.js";

const plain = stripVTControlCharacters;

describe("formatPercent", () => {
	it.each([
		[12.3, "12.30%"],
		[0, "0.00%"],
		// The route gave more than the spot price: nothing was lost.
		[-0.4, "0.00%"],
		// Nobody has a price. "0.00%" would say that somebody looked.
		[null, "unknown"],
	])("%s is %s", (value, shown) => {
		expect(formatPercent(value)).toBe(shown);
	});
});

describe("formatResult", () => {
	it("leaves out what is not known and marks yes and no", () => {
		const lines = plain(
			formatResult({ chain: "base", gas: undefined, ready: true, expired: false })
		);

		expect(lines).toBe(
			["  chain         base", "  ready         ✓", "  expired       ✗"].join("\n")
		);
	});

	it("prints base units, which JSON has no way to write", () => {
		expect(plain(formatResult({ caps: { max: 5n } }))).toContain('{"max":"5"}');
		expect(JSON.parse(formatResult({ caps: { max: 5n } }, { json: true }))).toEqual({
			caps: { max: "5" },
		});
	});
});

describe("formatTable", () => {
	it("lines its columns up below the widest cell", () => {
		const table = plain(
			formatTable(
				["Token", "Balance"],
				[
					["ETH", "1"],
					["cbBTC-long", "0.5"],
				]
			)
		);

		const starts = table.split("\n").map((line) => line.search(/ {2}\S+ *$/) + 2);
		expect(new Set(starts)).toEqual(new Set([14]));
	});
});

describe("a failure", () => {
	const before = process.exitCode;
	let stdout: ReturnType<typeof vi.spyOn>;
	let stderr: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		process.exitCode = undefined;
		stdout = vi.spyOn(console, "log").mockImplementation(() => {});
		stderr = vi.spyOn(console, "error").mockImplementation(() => {});
	});
	afterEach(() => {
		process.exitCode = before;
		vi.restoreAllMocks();
	});

	it("goes to stderr for a person, with its code", () => {
		outputError(new FibxError(ErrorCode.TX_REVERTED, "Swap reverted."), { json: false });

		expect(plain(String(stderr.mock.calls[0]![0]))).toBe("✖ [TX_REVERTED] Swap reverted.");
		expect(stdout).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(1);
	});

	it("has no code to show when nobody knows what it is", () => {
		expect(plain(formatError(new Error("boom")))).toBe("✖ boom");
	});

	it("goes to stdout as JSON, with what is known about it", () => {
		const error = new FibxError(ErrorCode.TX_REVERTED, "Swap reverted.", { block: 7n });

		outputError(error, { json: true });

		expect(JSON.parse(String(stdout.mock.calls[0]![0]))).toEqual({
			error: true,
			code: "TX_REVERTED",
			message: "Swap reverted.",
			details: { block: "7" },
		});
		expect(stderr).not.toHaveBeenCalled();
	});

	// `fibx auth connect --json` prints one document per line.
	it("fits on one line for a command that streams them", () => {
		outputError(new Error("one"), { json: true, compact: true });

		expect(String(stdout.mock.calls[0]![0])).not.toContain("\n");
	});

	it("exits 3 when the transaction may still land, wherever that was found out", () => {
		const unknown = new FibxError(ErrorCode.TX_UNCONFIRMED, "It may still confirm.");

		outputError(new Error("wrapped by viem", { cause: unknown }), { json: true });

		expect(process.exitCode).toBe(3);
	});
});

describe("a spinner in a terminal", () => {
	const { isTTY } = process.stdout;
	const { columns } = process.stderr;
	afterEach(() => {
		process.stdout.isTTY = isTTY;
		process.stderr.columns = columns;
	});

	// ora divides by the width. With none it draws forever, in a loop that not
	// even Ctrl-C gets into, so this looks at the spinner without starting it.
	it.each([
		[80, true],
		[0, false],
	])("moves when that is %i columns wide: %s", (width, moves) => {
		process.stdout.isTTY = true;
		process.stderr.columns = width;

		expect("frame" in createSpinner("Working...")).toBe(moves);
	});
});

describe("a spinner without a terminal", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// "✔ Swap confirmed" used to come out ahead of the JSON.
	it("writes its lines to stderr, and nothing while it spins", () => {
		const out = vi.spyOn(console, "log").mockImplementation(() => {});
		const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
		const err = vi.spyOn(console, "error").mockImplementation(() => {});

		const spinner = createSpinner("Working...").start();
		spinner.text = "Still working...";
		spinner.info("Sent").start("Waiting...").warn("Slow").fail("Broken").succeed("Done");
		spinner.stop();

		expect(out).not.toHaveBeenCalled();
		expect(write).not.toHaveBeenCalled();
		expect(err.mock.calls.map(([line]) => plain(String(line)))).toEqual([
			"ℹ Sent",
			"⚠ Slow",
			"✖ Broken",
			"✔ Done",
		]);
	});
});
