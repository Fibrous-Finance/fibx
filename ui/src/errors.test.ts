import { describe, expect, it } from "vitest";
import { approvalIn, explainError, hashIn, provesNotSent } from "./errors.js";
import { ToolError } from "./rpc.js";

const TERMS = { from: "ETH", to: "USDC", amount: "0.5", slippage: 0.5 };
/** As the server sends one: a code, its own sentence, and the text behind it. */
const refused = (code: string, message: string, details?: unknown, raw = message) =>
	new ToolError(message, code, raw, details);

describe("explainError", () => {
	it("gives the server's reason under a headline of its own", () => {
		const message = "The transaction would revert: STF.";
		expect(explainError(refused("SIMULATION_FAILED", message))).toEqual({
			title: "The simulation failed",
			detail: message,
			severity: "error",
		});
	});

	// The amounts say more than "the balance does not cover it".
	it("puts a shortfall in numbers when it has them", () => {
		const error = refused("INSUFFICIENT_FUNDS", "The token balance does not cover it.");
		expect(explainError(error, { terms: TERMS, balance: "0.2" }).detail).toBe(
			"You have 0.2 ETH; this needs 0.5."
		);
		// Enough for the amount, so it is the fee that is missing.
		expect(explainError(error, { terms: TERMS, balance: "0.5" }).detail).toBe(error.message);
	});

	it("repeats what the policy said, without the commands it ends on", () => {
		const error = refused(
			"POLICY_BLOCKED",
			"Policy expired on 2026-12-01. Extend it with `fibx policy set expiry <YYYY-MM-DD>`, or remove it with `fibx policy clear expiry`. See all rules with `fibx policy show`."
		);
		expect(explainError(error)).toMatchObject({
			title: "Blocked by your signing policy",
			detail: "Policy expired on 2026-12-01.",
			action: "policy",
		});
	});

	// The server's own sentence is about the user, for a model to pass on.
	it("turns a refusal to act for a model into what to run", () => {
		const message = "Log out? Only the user can decide this, and this client cannot ask them.";
		const error = refused("CONFIRMATION_REQUIRED", message, { command: "fibx auth logout" });
		expect(explainError(error).detail).toBe("Run `fibx auth logout` there.");
		const declined = refused("CONFIRMATION_REQUIRED", "The user did not agree.", {
			answer: "decline",
		});
		expect(explainError(declined).title).toBe("Not confirmed, so nothing changed");
	});

	it("names both wallets when another one signs than the card shows", () => {
		const [shown, signer] = [`0xAAAA${"0".repeat(32)}1111`, `0xBBBB${"0".repeat(32)}2222`];
		const error = refused("WALLET_ERROR", "Not that one.", { walletAddress: signer });
		expect(explainError(error, { wallet: shown })).toMatchObject({
			title: "Another wallet is connected now",
			detail: "This card showed 0xAAAA…1111, and FibX signs with 0xBBBB…2222 since. Nothing was sent.",
			action: "refresh",
		});
		// The same one, in another spelling: something else is wrong with it.
		const { title, action } = explainError(error, { wallet: signer.toLowerCase() });
		expect(title).toBe("The wallet could not do this");
		expect(action).toBeUndefined();
	});

	// The server knows what would have gone, a key or a file it cannot read.
	it("says what a card that was out of date would have deleted", () => {
		const message = "This would have deleted the private key of 0x1. Nothing was deleted.";
		const error = refused("CONFIRMATION_REQUIRED", message, { changed: true });
		expect(explainError(error)).toEqual({
			title: "This card was out of date",
			detail: message,
			severity: "warning",
			action: "refresh",
		});
	});

	// The card says it in its own words, and has no terminal to run a command in.
	it("leaves an approval before the failure to the card", () => {
		const said =
			"The price moved. The approval before it went through (0xabc), so another try starts from there. To take it back: `fibx revoke 0x1 --chain monad`.";
		const approval = { txHash: "0xabc", status: "confirmed" };
		expect(explainError(refused("PRICE_MOVED", said, { approval }))).toEqual({
			title: "The price moved",
			detail: "The price moved.",
			severity: "warning",
			action: "requote",
		});
	});

	// A running server never sees a wallet that was paired from a terminal.
	it.each([
		[
			"SESSION_EXPIRED",
			"The WalletConnect session is no longer active.",
			" Pair again with `fibx auth connect`, and restart the MCP server if one was running. An agent can pair without a restart, with connect_wallet.",
		],
		[
			"UNSUPPORTED_CHAIN",
			"Your wallet did not approve transactions on base. Make sure base is set up in the wallet",
			", then run `fibx auth connect` to pair again.",
		],
	])("leaves pairing again after %s to the button", (code, reason, advice) => {
		expect(explainError(refused(code, reason + advice))).toMatchObject({
			detail: reason.replace(/\.?$/, "."),
			action: "connect",
		});
	});

	// Connecting a wallet here gets a session, and not the one that has the money.
	it("says how to get the same wallet back when its session ran out", () => {
		const message = "Session expired. Run `fibx auth login <email>` to sign in again.";
		expect(explainError(refused("SESSION_EXPIRED", message))).toMatchObject({
			detail: message,
			action: "connect",
		});
	});

	it("names the side of the pair that is not on the chain", () => {
		const error = (token: string) =>
			refused("TOKEN_NOT_SUPPORTED", `Token "${token}" not found on base.`, { token });
		expect(explainError(error("eth"), { terms: TERMS }).action).toBe("pick-from");
		expect(explainError(error("usdc"), { terms: TERMS })).toMatchObject({
			title: '"usdc" is not on this chain',
			action: "pick-to",
		});
	});

	// Advice to widen slippage on a response that may have been tampered with
	// would let more of it through.
	it("does not read a refused route as a price that moved", () => {
		const message =
			"The route API's response was refused: its minimum received, 1, is below the quoted 2450 less 0.5% slippage. Nothing was signed.";
		const explained = explainError(refused("ROUTE_REJECTED", message));
		expect(explained.title).toBe("FibX refused this quote");
		expect(`${explained.title} ${explained.detail}`).not.toMatch(/raise|moved/i);
	});

	it("puts the text behind a sentence in the disclosure, and never repeats the sentence there", () => {
		const raw = 'RPC Request failed. Request body: {"method":"eth_call"}';
		const sentence = "The chain's RPC did not answer.";
		expect(explainError(refused("RPC_ERROR", sentence, undefined, raw)).raw).toBe(raw);
		expect(explainError(refused("RPC_ERROR", sentence)).raw).toBeUndefined();
	});

	it("keeps the first line of what it does not know, and all of it on request", () => {
		const message = "Something odd happened\nwith many lines";
		expect(explainError(new Error(message))).toEqual({
			title: "Something odd happened",
			raw: message,
			severity: "error",
		});
	});

	it("has words for a call that was not answered", () => {
		const explained = explainError(new Error("MCP error -32001: Request timed out"));
		expect(explained.title).toBe("No answer in time");
	});
});

// The difference between "try again" and paying twice.
describe("provesNotSent", () => {
	it.each(["WALLET_REJECTED", "POLICY_BLOCKED", "PRICE_MOVED", "CANCELLED", "RPC_ERROR"])(
		"believes a server that refused with %s",
		(code) => expect(provesNotSent(refused(code, "No."))).toBe(true)
	);

	// The server waits for the approval's receipt only. These two are that receipt.
	it.each(["TX_REVERTED", "TX_REPLACED"])("knows that %s stopped before the swap", (code) =>
		expect(provesNotSent(refused(code, "No.", { txHash: "0xapproval" }))).toBe(true)
	);

	it.each(["TX_UNCONFIRMED", "UNKNOWN_ERROR"])("does not take %s for a refusal", (code) =>
		expect(provesNotSent(refused(code, "Perhaps."))).toBe(false)
	);

	it("takes nothing without a code for one", () => {
		expect(provesNotSent(new Error("MCP error -32001: Request timed out"))).toBe(false);
		expect(provesNotSent(new ToolError("The user said no.", undefined))).toBe(false);
		expect(provesNotSent("Not connected")).toBe(false);
	});
});

describe("the transactions an error names", () => {
	it("are its own, and the approval that went through before it", () => {
		const own = refused("TX_UNCONFIRMED", "?", { txHash: "0xabc" });
		expect([hashIn(own), approvalIn(own)]).toEqual(["0xabc", undefined]);
		const after = refused("PRICE_MOVED", "?", {
			approval: { txHash: "0xdef", status: "confirmed" },
		});
		expect([hashIn(after), approvalIn(after)]).toEqual([undefined, "0xdef"]);
		const during = refused("TX_UNCONFIRMED", "?", {
			txHash: "0xdef",
			approval: { txHash: "0xdef", status: "unknown" },
		});
		expect([hashIn(during), approvalIn(during)]).toEqual(["0xdef", undefined]);
	});

	it.each([undefined, null, "0xabc", { approval: null }, { approval: "0xdef", txHash: 1 }])(
		"are none in %o",
		(details) => {
			const error = refused("RPC_ERROR", "?", details);
			expect([hashIn(error), approvalIn(error)]).toEqual([undefined, undefined]);
		}
	);
});
