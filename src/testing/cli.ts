import { format } from "node:util";
import { vi } from "vitest";
import { run } from "../cli.js";

/** What a command line left behind, as a shell sees it. */
export interface Finished {
	stdout: string;
	stderr: string;
	exitCode: number;
}

/** What the command has printed so far, for a test that looks while it runs. */
export const screen = { stdout: "", stderr: "" };

/** Runs `fibx <args>` in this process, with stdout and stderr captured. */
export async function fibx(...args: string[]): Promise<Finished> {
	const print = (stream: keyof typeof screen) => (text: unknown) => {
		screen[stream] += String(text);
		return true;
	};
	const [out, err] = [print("stdout"), print("stderr")];
	screen.stdout = "";
	screen.stderr = "";
	const spies = [
		vi.spyOn(process.stdout, "write").mockImplementation(out),
		vi.spyOn(process.stderr, "write").mockImplementation(err),
		// vitest's console has streams of its own.
		vi.spyOn(console, "log").mockImplementation((...line) => void out(`${format(...line)}\n`)),
		vi
			.spyOn(console, "error")
			.mockImplementation((...line) => void err(`${format(...line)}\n`)),
	];
	const before = process.exitCode;
	process.exitCode = undefined;
	try {
		await run(args, "9.9.9");
		return { ...screen, exitCode: Number(process.exitCode ?? 0) };
	} finally {
		process.exitCode = before;
		for (const spy of spies) spy.mockRestore();
	}
}

/**
 * The same with `--json`. `data` is what stdout holds, which has to be one JSON
 * document and nothing else: a second one, or a stray line, does not parse.
 */
export async function fibxJson(
	...args: string[]
): Promise<Finished & { data: Record<string, unknown> }> {
	const finished = await fibx(...args, "--json");
	return { ...finished, data: JSON.parse(finished.stdout) as Record<string, unknown> };
}
