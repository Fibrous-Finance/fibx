import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanUp } from "../../lib/cleanup.js";
import { paths } from "../../lib/config.js";
import { loadSession, saveSession } from "../../services/auth/session.js";
import { SUPPORTED_CHAINS } from "../../services/chain/constants.js";
import { configService } from "../../services/config/config.js";
import { connectHost } from "../../testing/mcp.js";
import { FakeNetwork } from "../../testing/network.js";
import { FakeRelay, type RelayOptions } from "../../testing/relay.js";
import { FRIEND, importTestKey, resetMachine, WALLET } from "../../testing/wallet.js";

vi.mock("@walletconnect/sign-client", () => ({
	default: { init: (options: RelayOptions) => relay.init(options) },
}));

let network: FakeNetwork;
let relay: FakeRelay;

beforeEach(async () => {
	await cleanUp();
	resetMachine();
	network = new FakeNetwork().install();
	relay = new FakeRelay();
});

const SESSION_FILE = join(paths.config, "session.json");
const createdAt = "2026-12-01T00:00:00.000Z";

function signInWithPrivy(expiresIn = 3_600): void {
	const claims = { exp: Math.floor(Date.now() / 1000) + expiresIn };
	saveSession({
		walletAddress: WALLET,
		createdAt,
		type: "privy",
		walletId: "wallet-1",
		userJwt: `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`,
	});
}

/** Sessions that signing in brings back, so nobody is asked before they go. */
const REPLACEABLE: [what: string, signIn: () => void][] = [
	["no session", () => {}],
	["a Privy session", () => signInWithPrivy()],
	[
		"a WalletConnect session",
		() => saveSession({ walletAddress: WALLET, createdAt, type: "walletconnect" }),
	],
];

type Host = Awaited<ReturnType<typeof connectHost>>;

describe("get_auth_status", () => {
	const status = async () => (await connectHost()).ask("get_auth_status");

	it("says who signs, and whether anyone has to approve", async () => {
		importTestKey();
		await expect(status()).resolves.toMatchObject({
			authenticated: true,
			sessionExpired: false,
			walletAddress: WALLET,
			sessionType: "private-key",
			requiresApprovalPerTransaction: false,
		});

		saveSession({ walletAddress: WALLET, createdAt, type: "walletconnect" });
		await expect(status()).resolves.toMatchObject({ requiresApprovalPerTransaction: true });
	});

	// Still "authenticated", a model went on to a swap that could not be signed.
	// Simply not, it lost sight of the wallet the user was asking about.
	it("tells an expired session from none, and keeps its address", async () => {
		signInWithPrivy(-60);
		await expect(status()).resolves.toMatchObject({
			authenticated: false,
			sessionExpired: true,
			walletAddress: WALLET,
		});

		resetMachine();
		await expect(status()).resolves.toMatchObject({
			authenticated: false,
			sessionExpired: false,
			walletAddress: null,
		});
	});

	it("does not take a damaged session for none", async () => {
		mkdirSync(paths.config, { recursive: true });
		writeFileSync(SESSION_FILE, "{");

		await expect(status()).resolves.toMatchObject({
			success: false,
			code: "WALLET_ERROR",
			error: expect.stringContaining(SESSION_FILE),
		});
	});

	it("answers when the Fibrous API does not", async () => {
		network.down.add("api.fibrous.finance");

		await expect(status()).resolves.toMatchObject({ fibrousStatus: "unreachable" });
	});
});

describe("config_action", () => {
	const WITH_KEY = "https://rpc.example.com/v2/SECRET?apikey=SECRET";
	const SET = { action: "set-rpc", chain: "base", url: WITH_KEY };
	beforeEach(() => void network.hosts.set("rpc.example.com", "base"));

	/**
	 * An RPC URL is a credential as often as not, and everything a tool returns is
	 * in the model's context, its provider's logs and the chat.
	 */
	it("never shows an endpoint past its host", async () => {
		const { call, questions } = await connectHost({ answer: () => "accept" });

		for (const args of [SET, { action: "get-rpc", chain: "base" }, { action: "list" }]) {
			const answer = JSON.stringify(await call("config_action", args));
			expect(answer).toContain("https://rpc.example.com/…");
			expect(answer).not.toContain("SECRET");
		}
		expect(questions.join()).not.toContain("SECRET");
		expect(configService.getRpcUrl("base")).toBe(WITH_KEY);
	});

	it("does not show it in a refusal either", async () => {
		network.hosts.set("rpc.example.com", "monad");
		const { call } = await connectHost({ answer: () => "accept" });

		const answer = JSON.stringify(await call("config_action", SET));

		expect(answer).toContain("serves chain 143");
		expect(answer).not.toContain("SECRET");
	});

	// Asked afterwards, whoever runs the endpoint had already been told of the
	// user, and a URL can carry anything out in its path.
	it("asks before it contacts the endpoint, naming its host", async () => {
		let contacted: string[] | undefined;
		const { ask, questions } = await connectHost({
			answer: () => {
				contacted = [...network.requests];
				return "accept";
			},
		});

		await expect(ask("config_action", SET)).resolves.toMatchObject({ action: "set-rpc" });

		expect(questions).toEqual([expect.stringMatching(/rpc\.example\.com.*base/)]);
		expect(contacted).toEqual([]);
		expect(network.requests).toEqual(["rpc eth_chainId"]);
	});

	it.each([
		["declines", { answer: () => "decline" as const }],
		["cannot be asked", {}],
	])("contacts and saves nothing when the user %s", async (_what, host) => {
		const { ask } = await connectHost(host);

		await expect(ask("config_action", SET)).resolves.toMatchObject({
			code: "CONFIRMATION_REQUIRED",
		});
		expect(network.requests).toEqual([]);
		expect(configService.getRpcUrl("base")).toBeUndefined();
	});

	it.each(["http://rpc.example.com", "rpc.example.com"])(
		"does not bother the user with one it would refuse: %s",
		async (url) => {
			const { ask, questions } = await connectHost({ answer: () => "accept" });

			await expect(ask("config_action", { ...SET, url })).resolves.toMatchObject({
				code: "VALIDATION_ERROR",
			});
			expect(questions).toEqual([]);
		}
	);

	it("reads and resets without asking", async () => {
		configService.setRpcUrl("base", WITH_KEY);
		configService.setRpcUrl("monad", WITH_KEY);
		const { ask, questions } = await connectHost({ answer: () => "decline" });
		const [builtIn] = SUPPORTED_CHAINS.base.rpcUrls;

		await ask("config_action", { action: "reset-rpc", chain: "base" });
		await expect(
			ask("config_action", { action: "get-rpc", chain: "base" })
		).resolves.toMatchObject({ url: builtIn, custom: false });
		expect(configService.getConfig().rpcUrls).toEqual({ monad: WITH_KEY });

		await ask("config_action", { action: "reset-rpc" });
		await expect(ask("config_action", { action: "list" })).resolves.toMatchObject({
			rpcUrls: {},
		});
		expect(questions).toEqual([]);
	});

	it("does not list a chain that FibX no longer offers", async () => {
		configService.setRpcUrl("citrea", WITH_KEY);
		configService.setRpcUrl("monad", WITH_KEY);
		const { ask } = await connectHost();

		await expect(ask("config_action", { action: "list" })).resolves.toMatchObject({
			rpcUrls: { monad: "https://rpc.example.com/…" },
		});
		expect(JSON.stringify(await ask("config_action", { action: "list" }))).not.toContain(
			"citrea"
		);
	});

	it.each([
		[{ action: "get-rpc" }, "chain"],
		[{ action: "set-rpc", chain: "base" }, "url"],
	])("says what is missing: %o", async (args, missing) => {
		const { ask } = await connectHost({ answer: () => "accept" });

		await expect(ask("config_action", args)).resolves.toMatchObject({
			code: "VALIDATION_ERROR",
			error: expect.stringContaining(`\`${missing}\``),
		});
	});
});

describe("connect_wallet", () => {
	const poll = async ({ ask }: Host, pairingId: unknown) =>
		vi.waitFor(async () => {
			const answer = await ask("get_connect_status", { pairingId });
			expect(answer.status).not.toBe("pending");
			return answer;
		});

	it("returns the link at once, and the wallet when it has answered", async () => {
		let approve = () => {};
		relay.onPairing = () => new Promise((resolve) => (approve = () => resolve(["base"])));
		const host = await connectHost();

		const { uri, pairingId } = await host.ask("connect_wallet");
		expect(uri).toMatch(/^wc:/);
		await expect(host.ask("get_connect_status", { pairingId })).resolves.toEqual({
			status: "pending",
		});
		expect(loadSession()).toBeNull();

		approve();

		await expect(poll(host, pairingId)).resolves.toEqual({
			status: "connected",
			address: WALLET,
		});
		expect(loadSession()).toMatchObject({ type: "walletconnect", wcTopic: "topic-1" });
	});

	it("reports a wallet that declined, with its reason", async () => {
		relay.onPairing = () => Promise.reject({ code: 5000, message: "User rejected." });
		const host = await connectHost();

		const { pairingId } = await host.ask("connect_wallet");

		await expect(poll(host, pairingId)).resolves.toEqual({
			status: "failed",
			error: "Wallet did not approve the connection: User rejected.",
		});
	});

	it("does not know a pairing it did not start", async () => {
		const { ask } = await connectHost();

		await expect(ask("get_connect_status", { pairingId: "nope" })).resolves.toEqual({
			status: "unknown",
		});
	});

	it("ends the pairing it replaces", async () => {
		const host = await connectHost();
		await poll(host, (await host.ask("connect_wallet")).pairingId);

		await poll(host, (await host.ask("connect_wallet")).pairingId);

		expect(relay.ended).toEqual(["topic-1"]);
		expect(loadSession()).toMatchObject({ wcTopic: "topic-2" });
	});

	it.each(REPLACEABLE)("does not ask over %s", async (_what, signIn) => {
		signIn();
		const { ask, questions } = await connectHost({ answer: () => "decline" });

		await expect(ask("connect_wallet")).resolves.toMatchObject({
			uri: expect.stringMatching(/^wc:/),
		});
		expect(questions).toEqual([]);
	});
});

/** FibX may hold the only copy, and a model can be talked into calling either. */
describe("an imported key", () => {
	let before: string;
	beforeEach(() => {
		importTestKey();
		before = readFileSync(SESSION_FILE, "utf-8");
	});

	it.each([
		["connect_wallet", "fibx auth connect"],
		["logout", "fibx auth logout"],
	])("outlives %s when the user declines, or cannot be asked", async (tool, command) => {
		const asked = await connectHost({ answer: () => "decline" });
		await expect(asked.ask(tool)).resolves.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
		expect(asked.questions).toEqual([
			expect.stringContaining(`deletes the private key of ${WALLET}`),
		]);

		const { ask } = await connectHost();
		await expect(ask(tool)).resolves.toMatchObject({
			code: "CONFIRMATION_REQUIRED",
			details: { command },
		});

		expect(readFileSync(SESSION_FILE, "utf-8")).toBe(before);
		expect(relay.started).toBe(0);
	});

	it("goes with a logout they agreed to", async () => {
		const { ask, questions } = await connectHost({ answer: () => "accept" });

		await expect(ask("logout")).resolves.toMatchObject({ ok: true });
		expect(questions).toHaveLength(1);
		expect(loadSession()).toBeNull();
	});

	// The question can wait for minutes, and it was about another key.
	it("outlives a yes that was meant for the one before it", async () => {
		const { ask } = await connectHost({
			answer: () => {
				importTestKey({ walletAddress: FRIEND });
				return "accept";
			},
		});

		await expect(ask("logout")).resolves.toMatchObject({
			code: "CONFIRMATION_REQUIRED",
			error: expect.stringContaining(FRIEND),
			details: { changed: true },
		});
		expect(loadSession()?.walletAddress).toBe(FRIEND);
	});

	// Pressing the button is the agreement.
	it("goes with a click on a card that shows it, unasked", async () => {
		const { ask, questions } = await connectHost({ drawsApps: true, answer: () => "decline" });
		const { walletAddress, sessionType } = await ask("get_auth_status");

		await expect(ask("app_logout", { walletAddress, sessionType })).resolves.toMatchObject({
			ok: true,
		});
		expect(questions).toEqual([]);
		expect(loadSession()).toBeNull();
	});

	/**
	 * A card stays in the chat while the user signs in some other way. "End session"
	 * on one that showed a Privy wallet deleted the key imported since.
	 */
	describe.each(["app_logout", "app_connect_wallet"])("outlives %s", (tool) => {
		it.each([
			["a Privy session", { walletAddress: WALLET, sessionType: "privy" }],
			["another imported key", { walletAddress: FRIEND, sessionType: "private-key" }],
			["no wallet", { walletAddress: null, sessionType: null }],
			["nothing it could name", {}],
		])("from a card that shows %s", async (_what, shown) => {
			const { ask } = await connectHost({ drawsApps: true });

			await expect(ask(tool, shown)).resolves.toMatchObject({
				code: "CONFIRMATION_REQUIRED",
				error: expect.stringContaining("Nothing was deleted."),
				details: { changed: true },
			});

			expect(readFileSync(SESSION_FILE, "utf-8")).toBe(before);
			expect(relay.started).toBe(0);
		});
	});

	it("is still there when they agreed and the wallet then declined", async () => {
		relay.onPairing = () => Promise.reject({ code: 5000, message: "User rejected." });
		const { ask } = await connectHost({ answer: () => "accept" });

		const { pairingId } = await ask("connect_wallet");
		await vi.waitFor(async () =>
			expect(await ask("get_connect_status", { pairingId })).toMatchObject({
				status: "failed",
			})
		);

		expect(readFileSync(SESSION_FILE, "utf-8")).toBe(before);
	});

	/**
	 * A pairing stays open for minutes, and whoever has its link can approve it.
	 * Nobody was asked about a key that was not there when it started.
	 */
	it("that came while a pairing was waiting is not lost to its approval", async () => {
		resetMachine();
		let approve = () => {};
		relay.onPairing = () => new Promise((resolve) => (approve = () => resolve(["base"])));
		const { ask } = await connectHost();
		const { pairingId } = await ask("connect_wallet");
		importTestKey();

		approve();

		await vi.waitFor(async () =>
			expect(await ask("get_connect_status", { pairingId })).toMatchObject({
				status: "failed",
				error: expect.stringContaining("private key"),
			})
		);
		expect(loadSession()?.type).toBe("private-key");
		// The wallet should not go on listing a connection nobody uses.
		await vi.waitFor(() => expect(relay.ended).toEqual(["topic-1"]));
	});
});

describe("logout", () => {
	it.each(REPLACEABLE)("does not ask over %s", async (_what, signIn) => {
		signIn();
		const { ask, questions } = await connectHost({ answer: () => "decline" });

		await expect(ask("logout")).resolves.toMatchObject({ ok: true });
		expect(questions).toEqual([]);
		expect(loadSession()).toBeNull();
	});

	// The user asked to leave, and a relay that is down is no reason to stay.
	it("ends the pairing, and the session even when the wallet cannot be told", async () => {
		const host = await connectHost();
		await host.ask("connect_wallet");
		await vi.waitFor(() => expect(loadSession()?.type).toBe("walletconnect"));
		await host.ask("logout");
		expect(relay.ended).toEqual(["topic-1"]);

		await host.ask("connect_wallet");
		await vi.waitFor(() => expect(loadSession()?.type).toBe("walletconnect"));
		relay.reachable = false;

		await expect(host.ask("logout")).resolves.toMatchObject({ ok: true });
		expect(loadSession()).toBeNull();
	});
});
