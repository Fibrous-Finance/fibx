import { beforeEach, describe, expect, it } from "vitest";
import { fibx, fibxJson } from "../../testing/cli.js";
import { FakeNetwork } from "../../testing/network.js";
import { importTestKey, resetMachine, WALLET } from "../../testing/wallet.js";

let network: FakeNetwork;

beforeEach(() => {
	resetMachine();
	importTestKey();
	network = new FakeNetwork().install();
});

describe("fibx balance", () => {
	it("shows what the wallet holds on the chain it is told", async () => {
		network.native = 10n ** 18n;
		network.hold("monad", "BTC.b", WALLET, 150_000_000n);

		const { stdout } = await fibx("balance", "--chain", "monad");

		expect(stdout).toContain(`Wallet: ${WALLET}`);
		expect(stdout).toMatch(/^ {2}MON +1 +$/m);
		expect(stdout).toMatch(/^ {2}BTC\.b +1\.5 +$/m);
		expect(stdout).not.toContain("WMON");
	});

	it("says so when there is nothing", async () => {
		network.native = 0n;

		const { stdout, exitCode } = await fibx("balance");

		expect(stdout).toContain("No balances found.");
		expect(exitCode).toBe(0);
	});

	// The balances share an object with these two, and a token can be called
	// anything.
	it("does not let a token take the place of the wallet or the chain", async () => {
		const dai = network.token("base", "DAI");
		const address = "0x1111111111111111111111111111111111111111";
		network.tokens.base.push({ ...dai, symbol: "wallet", decimals: 6, address });
		dai.symbol = "chain";
		network.hold("base", "wallet", WALLET, 5_000_000n);
		network.hold("base", "chain", WALLET, 10n ** 18n);

		const { data } = await fibxJson("balance");

		expect(data).toEqual({ wallet: WALLET, chain: "base", ETH: "10" });
	});
});

describe("fibx address and fibx wallets", () => {
	it("name the wallet and how it signs", async () => {
		await expect(fibxJson("address")).resolves.toMatchObject({ data: { address: WALLET } });
		await expect(fibxJson("wallets")).resolves.toMatchObject({
			data: { address: WALLET, type: "private-key" },
		});
	});

	it("exit 1 without one, and say how to get one", async () => {
		resetMachine();

		for (const command of ["address", "wallets"]) {
			const { stdout, stderr, exitCode } = await fibx(command);

			expect(stderr).toContain("fibx auth setup");
			expect(stdout).toBe("");
			expect(exitCode).toBe(1);
		}
	});

	// An expired session still has an address to receive on.
	it("work when the session has expired, and say that it has", async () => {
		const payload = Buffer.from(JSON.stringify({ exp: 1 })).toString("base64url");
		importTestKey({
			type: "privy",
			privateKey: undefined,
			walletId: "wallet-1",
			userJwt: `header.${payload}.signature`,
		});

		await expect(fibxJson("address")).resolves.toMatchObject({
			data: { address: WALLET, walletId: "wallet-1" },
			exitCode: 0,
		});
		await expect(fibxJson("wallets")).resolves.toMatchObject({
			data: { type: "privy", expired: true },
			exitCode: 0,
		});
	});
});
