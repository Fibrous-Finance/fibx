import { beforeEach, describe, expect, it } from "vitest";
import { ErrorCode } from "../../lib/errors.js";
import { FakeNetwork } from "../../testing/network.js";
import { resetMachine } from "../../testing/wallet.js";
import { SUPPORTED_CHAINS } from "../chain/constants.js";
import { configService } from "./config.js";
import { setCustomRpc } from "./rpc-url.js";

let network: FakeNetwork;

beforeEach(() => {
	resetMachine();
	network = new FakeNetwork().install();
});

const setFor = (url: string) => setCustomRpc(SUPPORTED_CHAINS.base, url);
const saved = () => configService.getRpcUrl("base");

describe("a custom RPC that is accepted", () => {
	it.each([
		"https://rpc.example.com/v2/key",
		"http://localhost:8545",
		"http://127.0.0.1:8545/",
		"http://[::1]:8545",
	])("is saved as it was written: %s", async (url) => {
		network.hosts.set(new URL(url).host, "base");

		await setFor(url);

		expect(saved()).toBe(url);
	});
});

/** Balances, fees and receipts are whatever the endpoint says they are. */
describe("a custom RPC that is refused", () => {
	beforeEach(() => configService.setRpcUrl("base", "https://the-one-before.example"));

	/**
	 * Anyone on the way could answer for a plain-HTTP one. The last ones only look
	 * like this machine.
	 */
	it.each([
		"http://rpc.example.com",
		"http://192.168.1.10:8545",
		"http://localhost.example.com",
		"http://localhost@rpc.example.com",
		"ws://localhost:8545",
		"file:///etc/passwd",
		"rpc.example.com",
		"",
	])("for its address, without a request to it: %s", async (url) => {
		if (URL.canParse(url)) network.hosts.set(new URL(url).host, "base");

		await expect(setFor(url)).rejects.toMatchObject({ code: ErrorCode.VALIDATION_ERROR });
		expect(network.requests).toEqual([]);
		expect(saved()).toBe("https://the-one-before.example");
	});

	// A Base endpoint saved for Monad reported the ETH balance as MON.
	it("for serving another chain, which is named", async () => {
		network.hosts.set("rpc.example.com", "monad");

		await expect(setFor("https://rpc.example.com/v2/key")).rejects.toMatchObject({
			code: ErrorCode.VALIDATION_ERROR,
			message: expect.stringMatching(/rpc\.example\.com serves chain 143, not base/),
		});
		expect(saved()).toBe("https://the-one-before.example");
	});

	it.each([
		["does not answer", () => network.down.add("rpc.example.com")],
		["is some other web server", () => {}],
	])("when it %s, by its host alone", async (_what, arrange) => {
		arrange();

		await expect(setFor("https://rpc.example.com/v2/SECRET")).rejects.toMatchObject({
			code: ErrorCode.RPC_ERROR,
			message: expect.stringMatching(/^rpc\.example\.com did not answer/),
		});
		expect(saved()).toBe("https://the-one-before.example");
	});
});
