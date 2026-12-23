import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, vi } from "vitest";

/**
 * Runs before every test file and gives it a config and cache directory of its
 * own.
 *
 * The real ones hold a live session, an encrypted private key and a WalletConnect
 * pairing, and no environment variable moves them on macOS: env-paths ignores
 * XDG_CONFIG_HOME there. So the package itself is replaced. A test that forgets
 * to isolate itself can no longer delete the developer's wallet, which one very
 * nearly did.
 */
const directory = mkdtempSync(join(tmpdir(), "fibx-test-"));

vi.mock("env-paths", () => ({
	default: () => ({
		config: join(directory, "config"),
		cache: join(directory, "cache"),
		data: join(directory, "data"),
		log: join(directory, "log"),
		temp: join(directory, "temp"),
	}),
}));

// Nor the network: whatever is not played by a test is a bug in the test.
globalThis.fetch = (input) =>
	Promise.reject(
		new Error(`A test asked the network for ${input instanceof Request ? input.url : input}`)
	);

// A developer's own settings must not decide a test either.
for (const name of Object.keys(process.env)) {
	if (name.startsWith("FIBX_")) delete process.env[name];
}

afterAll(() => rmSync(directory, { recursive: true, force: true }));
