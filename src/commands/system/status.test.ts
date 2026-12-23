import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { paths } from "../../lib/config.js";
import { ErrorCode } from "../../lib/errors.js";
import { fibx, fibxJson } from "../../testing/cli.js";
import { FakeNetwork } from "../../testing/network.js";
import { importTestKey, resetMachine, WALLET } from "../../testing/wallet.js";

let network: FakeNetwork;

beforeEach(() => {
	resetMachine();
	network = new FakeNetwork().install();
});

const tokenThatExpires = (inSeconds: number) => {
	const exp = Math.floor(Date.now() / 1000) + inSeconds;
	return `header.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.signature`;
};
const signInWithPrivy = (userJwt: string) =>
	importTestKey({ type: "privy", privateKey: undefined, walletId: "wallet-1", userJwt });

describe("fibx status", () => {
	it("tells who is signed in, and how", async () => {
		importTestKey();

		await expect(fibxJson("status", "--chain", "monad")).resolves.toMatchObject({
			data: {
				chain: "monad",
				chainId: 143,
				authenticated: true,
				wallet: WALLET,
				type: "private-key",
				fibrous: "✓ healthy",
			},
			exitCode: 0,
		});
	});

	it("works without a wallet", async () => {
		await expect(fibxJson("status")).resolves.toMatchObject({
			data: { authenticated: false, wallet: "N/A" },
			exitCode: 0,
		});
	});

	// "Signed in" was the answer, and the next trade failed for want of a session.
	it("does not call an expired session signed in", async () => {
		signInWithPrivy(tokenThatExpires(-60));

		const { data, exitCode } = await fibxJson("status");

		expect(data).toMatchObject({ authenticated: false, sessionExpired: true, wallet: WALLET });
		expect(exitCode).toBe(0);
	});

	it("does not call one that lasts expired", async () => {
		signInWithPrivy(tokenThatExpires(3_600));

		const { data } = await fibxJson("status");

		expect(data).toMatchObject({ authenticated: true });
		expect(data).not.toHaveProperty("sessionExpired");
	});

	it("says that Fibrous does not answer", async () => {
		network.down.add("api.fibrous.finance");

		const { stdout } = await fibx("status");

		expect(stdout).toContain("✗ unreachable");
	});

	// "Not signed in" would have someone sign in again, over what may be the
	// only copy of a key.
	it("fails for a session file that it cannot read", async () => {
		mkdirSync(paths.config, { recursive: true });
		writeFileSync(join(paths.config, "session.json"), "{");

		await expect(fibxJson("status")).resolves.toMatchObject({
			data: { error: true, code: ErrorCode.WALLET_ERROR },
			exitCode: 1,
		});
	});
});
