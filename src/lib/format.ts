import chalk from "chalk";
import ora, { type Ora } from "ora";
import { BLUE, MINT, SLATE } from "./brand.js";
import { ErrorCode } from "./errors.js";
import { explainError } from "./explain-error.js";

// ── Types ────────────────────────────────────────────────────────────

/** The options every command takes. Commander fills in both. */
export interface GlobalOptions {
	json: boolean;
	chain: string;
}

// ── Terminal Hyperlinks ──────────────────────────────────────────────

/** An escape code like a color is, so whatever turns those off turns this off. */
function hyperlink(text: string, url: string): string {
	if (!process.stdout.isTTY || chalk.level === 0) return text;
	return `\x1b]8;;${url}\x07${text}\x1b]8;;\x07`;
}

// ── Semantic Colorization ────────────────────────────────────────────
// Colors values based on key name, not value type.

function colorizeValue(key: string, value: string): string {
	if (key === "explorer") return chalk.dim(hyperlink(value, value));
	if (key === "txHash") return chalk.hex(BLUE).dim(value);
	if (key === "revertReason") return chalk.red(value);
	if (key === "mode" && value.includes("SIMULATION")) return chalk.yellow(value);
	if (/fee/i.test(key) && !/usd/i.test(key)) return chalk.yellow(value);
	if (/usd/i.test(key)) return chalk.hex(MINT)(value);
	if (typeof value === "string" && /^0x[a-fA-F0-9]{40,}$/.test(value))
		return chalk.hex(BLUE).dim(value);
	return chalk.white(value);
}

function bigintReplacer(_key: string, value: unknown): unknown {
	return typeof value === "bigint" ? value.toString() : value;
}

/** Two decimals; "unknown" where nobody has a price, never a reassuring zero. */
export function formatPercent(value: number | null): string {
	if (value === null) return "unknown";
	return `${Math.max(0, value).toFixed(2)}%`;
}

// ── Result Formatting ────────────────────────────────────────────────
// Key-value output with semantic coloring and dynamic label width.

export function formatResult(data: Record<string, unknown>, options?: { json?: boolean }): string {
	if (options?.json) {
		return JSON.stringify(data, bigintReplacer, 2);
	}

	const entries = Object.entries(data).filter(([, value]) => value !== undefined);
	const labelWidth = Math.max(12, ...entries.map(([key]) => key.length)) + 2;

	return entries
		.map(([key, value]) => {
			const label = chalk.dim(key.padEnd(labelWidth));
			const val =
				typeof value === "string" || typeof value === "number"
					? colorizeValue(key, String(value))
					: typeof value === "boolean"
						? value
							? chalk.green("✓")
							: chalk.red("✗")
						: chalk.dim(JSON.stringify(value, bigintReplacer));
			return `  ${label}${val}`;
		})
		.join("\n");
}

// ── Output Helpers ───────────────────────────────────────────────────

export function outputResult(data: Record<string, unknown>, opts: { json?: boolean }): void {
	console.log(formatResult(data, { json: opts.json }));
}

/** The run ended without learning whether its transaction went through. */
const EXIT_OUTCOME_UNKNOWN = 3;

/**
 * The one way a CLI command reports a failure, with a non-zero exit code: 3
 * when a transaction may still land, so `fibx trade … || fibx trade …` can tell
 * that apart from one that failed, and 1 for everything else.
 *
 * With `--json` the failure is JSON on stdout in one shape —
 * `{ error: true, code, message, details? }` — with the codes the MCP tools
 * use. `compact` keeps it on one line, for a command that streams one JSON
 * document per line.
 */
export function outputError(error: unknown, opts: { json?: boolean; compact?: boolean }): void {
	const report = explainError(error);
	if (opts.json) {
		const body = { error: true, ...report };
		console.log(JSON.stringify(body, bigintReplacer, opts.compact ? undefined : 2));
	} else {
		console.error(formatError(error));
	}
	process.exitCode = report.code === ErrorCode.TX_UNCONFIRMED ? EXIT_OUTCOME_UNKNOWN : 1;
}

// ── Table Formatting ─────────────────────────────────────────────────
// Headers with separator and zebra-striped rows.

export function formatTable(headers: string[], rows: string[][]): string {
	const colWidths = headers.map((h, colIdx) =>
		Math.max(h.length, ...rows.map((r) => (r[colIdx] ?? "").length))
	);

	const headerLine =
		"  " + headers.map((h, i) => chalk.bold.white(h.padEnd(colWidths[i]))).join("  ");
	const separator = "  " + colWidths.map((w) => chalk.dim("─".repeat(w))).join("  ");

	const dataLines = rows.map((row, rowIdx) => {
		const isEven = rowIdx % 2 === 0;
		return (
			"  " +
			row
				.map((cell, colIdx) => {
					const padded = (cell ?? "").padEnd(colWidths[colIdx]);
					if (colIdx === 0) return chalk.white(padded);
					return isEven ? chalk.hex(SLATE)(padded) : chalk.dim(padded);
				})
				.join("  ")
		);
	});

	return [headerLine, separator, ...dataLines].join("\n");
}

// ── Error Formatting ─────────────────────────────────────────────────

export function formatError(error: unknown): string {
	const { code, message } = explainError(error);
	return chalk.red(code === ErrorCode.UNKNOWN_ERROR ? `✖ ${message}` : `✖ [${code}] ${message}`);
}

// ── Message Helpers ──────────────────────────────────────────────────

export function success(msg: string): string {
	return chalk.hex(MINT).bold(`✔ ${msg}`);
}

export function warn(msg: string): string {
	return chalk.yellow(`⚠ ${msg}`);
}

// ── Spinner ──────────────────────────────────────────────────────────
// Returns ora() on TTY, NonTtySpinner on piped/CI output.

export type Spinner = Ora | NonTtySpinner;

export function createSpinner(text: string): Spinner {
	// Some terminals report a width of zero. ora divides by it and draws forever.
	if (!process.stdout.isTTY || !process.stderr.columns) return new NonTtySpinner(text);

	// By default ora keeps what is typed off the screen, and Ctrl-C with it: the
	// terminal no longer makes a signal of it, and nobody reads the key. The
	// transaction that someone was trying to stop went out.
	return ora({ text, spinner: "dots", discardStdin: false });
}

// Minimal shim for non-TTY environments (CI, piped output).
//
// Every line goes to stderr, as ora's do. stdout carries the result: a piped
// `--json` run used to get "✔ Swap confirmed" ahead of its JSON, and the
// output stopped parsing exactly where scripts read it.
class NonTtySpinner {
	text: string;
	constructor(initialText: string) {
		this.text = initialText;
	}
	start(text?: string): this {
		if (text) this.text = text;
		return this;
	}
	stop(): this {
		return this;
	}
	succeed(msg?: string): this {
		if (msg) console.error(success(msg));
		return this;
	}
	fail(msg?: string): this {
		if (msg) console.error(chalk.red(`✖ ${msg}`));
		return this;
	}
	info(msg?: string): this {
		if (msg) console.error(chalk.hex(BLUE)(`ℹ ${msg}`));
		return this;
	}
	warn(msg?: string): this {
		if (msg) console.error(chalk.yellow(`⚠ ${msg}`));
		return this;
	}
}
