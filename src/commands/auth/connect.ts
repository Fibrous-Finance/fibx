import { pairWallet } from "../../services/auth/pair.js";
import { renderQrTerminal } from "../../services/walletconnect/qr.js";
import {
	createSpinner,
	outputError,
	outputResult,
	type GlobalOptions,
	type Spinner,
} from "../../lib/format.js";
import { confirmKeyLoss, type ReplaceOptions } from "./confirm-key-loss.js";

/**
 * With `--json` this is NDJSON, one compact document per line, so a caller can
 * parse the URI as soon as it arrives and the result when it comes. Everything
 * on stdout has to keep to that, errors included.
 */
export async function authConnectCommand(
	opts: Pick<GlobalOptions, "json"> & ReplaceOptions
): Promise<void> {
	// Outside the try so the catch can stop it: ora only clears its interval when
	// told to, and declining in the wallet is the most ordinary way to land there.
	let spinner: Spinner | undefined;
	let failed = "Could not open a pairing";

	try {
		await confirmKeyLoss("Connecting a wallet", opts);

		spinner = createSpinner("Opening a WalletConnect pairing...").start();
		const { uri, approved } = await pairWallet();
		spinner.stop();

		if (opts.json) {
			console.log(JSON.stringify({ uri }));
		} else {
			console.log(await renderQrTerminal(uri));
			console.log("Scan with your wallet, or paste this URI into it:\n");
			console.log(uri + "\n");
		}

		failed = "Wallet did not connect";
		spinner = createSpinner("Waiting for approval in your wallet...").start();
		const address = await approved();
		spinner.succeed("Wallet connected");
		spinner = undefined;

		const result = {
			address,
			type: "walletconnect",
			message: "You're ready to go. Transactions will appear in your wallet for approval.",
		};
		if (opts.json) console.log(JSON.stringify(result));
		else outputResult(result, opts);
	} catch (error) {
		spinner?.fail(failed);
		outputError(error, { ...opts, compact: true });
	}
}
