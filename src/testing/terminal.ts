import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { vi } from "vitest";
import { screen } from "./cli.js";

/** Puts a stream of our own where the next `fibx()` reads its input. */
function connect(isTTY: boolean): PassThrough {
	const stdin = Object.assign(new PassThrough(), { isTTY });
	process.stdout.isTTY = isTTY;
	process.stderr.isTTY = isTTY;
	vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as unknown as typeof process.stdin);
	return stdin;
}

/**
 * No terminal on either end, as in a script or an agent's shell. `piped` is
 * what arrives on standard input; without it, nothing ever does.
 */
export function withoutTerminal(piped?: string): void {
	const stdin = connect(false);
	if (piped !== undefined) stdin.end(piped);
}

/**
 * A person at a terminal. The prompts are the real ones, so a test presses the
 * keys and finds out what they do: `\r` is Enter.
 */
export function atTerminal() {
	// On a "dumb" one, which many CI runners claim to be, readline edits nothing.
	vi.stubEnv("TERM", "xterm-256color");
	const stdin = connect(true);
	const seen = { stdout: 0, stderr: 0 };

	/** Waits for `text` to appear below what has been read before. */
	const reads = (text: string): Promise<void> =>
		vi.waitFor(
			() => {
				for (const stream of ["stdout", "stderr"] as const) {
					// A prompt breaks its lines at 80 columns, inside words too.
					const shown = stripVTControlCharacters(screen[stream]).replaceAll("\n", "");
					const at = shown.indexOf(text, seen[stream]);
					if (at < 0) continue;
					seen[stream] = at + text.length;
					return;
				}
				throw new Error(
					`"${text}" did not appear. On screen:\n${screen.stdout}${screen.stderr}`
				);
			},
			{ timeout: 4_000, interval: 10 }
		);

	const answers = async (question: string, keys: string): Promise<void> => {
		await reads(question);
		stdin.write(keys);
	};
	return { reads, answers };
}
