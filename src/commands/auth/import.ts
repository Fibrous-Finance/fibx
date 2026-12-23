import { text } from "node:stream/consumers";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { replaceSession } from "../../services/auth/replace.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { outputError, outputResult, warn, type GlobalOptions } from "../../lib/format.js";
import { confirmKeyLoss, type ReplaceOptions } from "./confirm-key-loss.js";

export interface ImportOptions extends Pick<GlobalOptions, "json">, ReplaceOptions {
	/** Read the key from standard input, for a machine without a terminal. */
	stdin?: boolean;
}

const NOT_A_KEY =
	"That is not a private key. One is 64 hexadecimal characters, with or without 0x in front.";

/** The key and the address it signs for. Null for anything else, which is never repeated. */
function parseKey(input: string): { privateKey: Hex; address: string } | null {
	// MetaMask exports a key without the 0x other wallets put in front.
	const [, digits] = /^\s*(?:0x)?([a-fA-F0-9]{64})\s*$/.exec(input) ?? [];
	if (!digits) return null;
	const privateKey: Hex = `0x${digits}`;
	try {
		return { privateKey, address: privateKeyToAccount(privateKey).address };
	} catch {
		// Not every 64 digits are a key, and the library's message has them in it.
		return null;
	}
}

/** Never as an argument: those end up in the shell's history and in `ps`. */
async function readKey({ stdin }: ImportOptions): Promise<string> {
	// Asked for even with --stdin: a terminal shows what is typed into it. Not
	// where stderr is redirected, though: nobody would see the prompt.
	if (process.stdin.isTTY && process.stderr.isTTY) {
		const { default: password } = await import("@inquirer/password");
		return password(
			{
				message: "Enter your private key:",
				// Nobody checks 64 characters by eye, and screens get recorded.
				toggleMask: false,
				validate: (input) => parseKey(input) !== null || NOT_A_KEY,
			},
			// The prompt is not part of the result.
			{ output: process.stderr }
		);
	}
	if (stdin && !process.stdin.isTTY) return text(process.stdin);
	throw new FibxError(
		ErrorCode.VALIDATION_ERROR,
		"There is no terminal to ask for the key in. Pass it on standard input: `fibx auth import --stdin < key.txt`."
	);
}

function describeStorage(): string {
	return process.env.FIBX_SESSION_SECRET
		? "The key is stored encrypted with FIBX_SESSION_SECRET, which has to be set whenever FibX signs."
		: "The key is stored encrypted, but the key to that lies beside it: anyone who can read your files can use this wallet.";
}

export async function authImportCommand(opts: ImportOptions): Promise<void> {
	try {
		await confirmKeyLoss("Importing another key", opts);
		const key = parseKey(await readKey(opts));
		if (!key) throw new FibxError(ErrorCode.VALIDATION_ERROR, NOT_A_KEY);
		const { privateKey, address } = key;

		await replaceSession({
			userId: "local-user",
			walletAddress: address,
			createdAt: new Date().toISOString(),
			type: "private-key",
			privateKey,
		});

		outputResult({ address, type: "private-key", message: "You're ready to go!" }, opts);
		console.error(
			warn(
				`${describeStorage()}\n` +
					"  Nothing limits how much it sends, or to whom, until you set a limit, e.g. `fibx policy set base.dailyValue 0.05`."
			)
		);
	} catch (error) {
		outputError(error, opts);
	}
}
