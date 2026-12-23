import input from "@inquirer/input";
import select, { Separator } from "@inquirer/select";
import chalk from "chalk";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { explainError } from "../../lib/explain-error.js";
import { outputError, type GlobalOptions } from "../../lib/format.js";
import { isSessionExpired, loadSession, type Session } from "../../services/auth/session.js";

const SIGNING_PROMPT = {
	message: "How should FibX sign?",
	choices: [
		{
			name: "Connect a wallet I already have",
			value: "connect",
			description: "Keys stay in your wallet. Every transaction goes to your phone.",
		},
		{
			name: "Create a wallet FibX can use on its own",
			value: "privy",
			description: "Held by Privy, bounded by its policy. Works while you are away.",
		},
		{
			name: "Import a private key onto this machine",
			value: "import",
			description: "Fully unattended. Nothing bounds it until you set `fibx policy`.",
		},
		new Separator(),
		{
			name: "None of these — I want my own wallet AND unattended operation",
			value: "explain",
			description: "Explains why that combination is not available yet.",
		},
		{
			name: "Cancel",
			value: "cancel",
			description: "Leave the current signing setup alone.",
		},
	],
} as const;

const EXPLANATION = `
  You want to keep your own wallet AND have FibX act while you are away.
  That combination is not available today, and it is worth knowing why.

  It needs ERC-7715 — a standard that lets a wallet grant a scoped,
  expiring permission instead of approving each transaction. Wallets do
  not yet expose it over WalletConnect, and the one implementation that
  exists routes through a hosted co-signer, which puts a third party back
  in the path.

  The closest options:

    Connect your wallet (1) keeps your keys where they are. Every
    transaction is approved on your phone.

    Import a key (3) runs unattended on this machine, and you set the
    limits yourself with \`fibx policy\`.
`;

const KINDS: Record<Session["type"], string> = {
	walletconnect: "your own wallet, over WalletConnect",
	"private-key": "a private key on this machine",
	privy: "a Privy wallet",
};

/**
 * What is signing today, so the reader knows what a choice would replace.
 * Silent when there is no session — a first run has nothing to warn about.
 */
function describeCurrentSetup(): string | null {
	let session: Session | null;
	try {
		session = loadSession();
	} catch (error) {
		// Signing in again is the way out of a damaged file, so go on to the menu.
		return `  ${explainError(error).message}\n`;
	}
	if (!session) return null;

	const kind = KINDS[session.type];
	return (
		`  ${isSessionExpired(session) ? `Last used: ${kind}, whose session has expired` : `Signing now: ${kind}`}\n` +
		`  ${session.walletAddress}\n` +
		`  Choosing a path below replaces this.\n`
	);
}

export async function authSetupCommand(opts: Pick<GlobalOptions, "json">): Promise<void> {
	try {
		if (!process.stdout.isTTY || !process.stdin.isTTY) {
			throw new FibxError(
				ErrorCode.VALIDATION_ERROR,
				"`fibx auth setup` asks questions, so it needs a terminal. Use `fibx auth connect`, `fibx auth login <email>` or `fibx auth import` directly."
			);
		}

		console.log(
			chalk.gray(
				"\n  FibX needs a way to sign transactions. Three paths, different trade-offs.\n"
			)
		);
		const current = describeCurrentSetup();
		if (current) console.log(chalk.gray(current));

		let choice = await select(SIGNING_PROMPT);
		// Reading why a combination is unavailable is not a reason to lose the choice.
		while (choice === "explain") {
			console.log(chalk.gray(EXPLANATION));
			choice = await select(SIGNING_PROMPT);
		}

		switch (choice) {
			case "connect": {
				const { authConnectCommand } = await import("./connect.js");
				return await authConnectCommand(opts);
			}
			case "privy": {
				const email = await input({ message: "Email for the one-time code:" });
				const { authLoginCommand } = await import("./login.js");
				return await authLoginCommand(email, opts);
			}
			case "import": {
				const { authImportCommand } = await import("./import.js");
				return await authImportCommand(opts);
			}
			case "cancel":
				console.log(chalk.gray("  Nothing changed.\n"));
		}
	} catch (error) {
		outputError(error, opts);
	}
}
