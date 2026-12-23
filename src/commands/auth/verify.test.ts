import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanUp } from "../../lib/cleanup.js";
import { loadSession } from "../../services/auth/session.js";
import { fibx, fibxJson } from "../../testing/cli.js";
import { FakeNetwork } from "../../testing/network.js";
import { FakeRelay, type RelayOptions } from "../../testing/relay.js";
import { FakeServer, refusal, VERIFIED } from "../../testing/server.js";
import { withoutTerminal } from "../../testing/terminal.js";
import { resetMachine, WALLET } from "../../testing/wallet.js";

vi.mock("@walletconnect/sign-client", () => ({
	default: { init: (options: RelayOptions) => relay.init(options) },
}));

let relay: FakeRelay;
let server: FakeServer;

beforeEach(async () => {
	await cleanUp();
	resetMachine();
	new FakeNetwork().install();
	relay = new FakeRelay();
	server = new FakeServer().install();
	withoutTerminal();
});

const EMAIL = "user@example.com";

describe("auth login", () => {
	it("has the code sent, and says what to do with it", async () => {
		const { exitCode, stdout } = await fibx("auth", "login", EMAIL);

		expect(exitCode).toBe(0);
		expect(stdout).toContain(`fibx auth verify ${EMAIL} <code>`);
		expect(server.requests).toMatchObject([{ path: "/auth/login", body: { email: EMAIL } }]);
	});

	it("does not say it was sent when it was not", async () => {
		server.answer = () => refusal(500, "Failed to send OTP. Please try again.");

		const { exitCode, stdout, stderr } = await fibx("auth", "login", EMAIL);

		expect(exitCode).toBe(1);
		expect(stdout).toBe("");
		expect(stderr).toContain("Failed to send OTP");
		expect(stderr).not.toContain("Code sent");
	});
});

describe("auth verify", () => {
	const verify = () => fibx("auth", "verify", EMAIL, "123456");

	// The token acts as the wallet for a week. It has no business in a log.
	it("signs in, and does not print the token", async () => {
		const { data, stdout, stderr } = await fibxJson("auth", "verify", EMAIL, "123456");

		expect(data).toMatchObject({ walletAddress: WALLET });
		expect(stdout + stderr).not.toContain(VERIFIED.token);
		expect(loadSession()).toMatchObject({
			type: "privy",
			walletAddress: WALLET,
			walletId: VERIFIED.walletId,
			userJwt: VERIFIED.token,
		});
	});

	// Somebody who had a wallet here and gets an empty one should notice.
	it.each([
		[true, "Existing wallet connected"],
		[false, "New wallet created"],
	])("says whether the wallet was there before: %s", async (isExisting, said) => {
		server.answer = () => Response.json({ ...VERIFIED, isExisting });

		expect((await verify()).stderr).toContain(said);
	});

	it("ends the WalletConnect pairing it replaces", async () => {
		await fibx("auth", "connect");

		await verify();

		expect(relay.ended).toEqual(["topic-1"]);
		expect(loadSession()?.type).toBe("privy");
	});

	it("leaves the wallet in use alone when the code is wrong", async () => {
		await fibx("auth", "connect");
		server.answer = () => refusal(401, "Invalid OTP code");

		const { exitCode, stderr } = await verify();

		expect(exitCode).toBe(1);
		expect(stderr).toContain("Invalid OTP code");
		expect(relay.ended).toEqual([]);
		expect(loadSession()?.type).toBe("walletconnect");
	});
});
