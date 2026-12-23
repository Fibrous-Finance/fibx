import type { Hash, TransactionReceipt } from "viem";
import type { ChainConfig } from "../services/chain/constants.js";
import { waitForSuccess } from "../services/chain/receipt.js";
import { ErrorCode, findFibxError } from "./errors.js";
import { createSpinner, outputError, type GlobalOptions, type Spinner } from "./format.js";

interface Steps {
	/** What the spinner says while the command works. */
	doing: string;
	/** Printed when it is through. Left out where the result speaks for itself. */
	done?: string;
	failed: string;
}

/** A command's life: a spinner, the work, its result, or the error and an exit code. */
export async function runCommand<T>(
	{ doing, done, failed }: Steps,
	work: (spinner: Spinner) => Promise<T>,
	render: (data: T) => void,
	opts: Pick<GlobalOptions, "json">
): Promise<void> {
	const spinner = createSpinner(doing).start();
	try {
		const result = await work(spinner);
		if (done) spinner.succeed(done);
		else spinner.stop();
		render(result);
	} catch (error) {
		// A transaction that is out but unconfirmed may still succeed, so the
		// line must not say that it failed.
		if (findFibxError(error)?.code === ErrorCode.TX_UNCONFIRMED) {
			spinner.warn("Not confirmed: it may still go through");
		} else {
			spinner.fail(failed);
		}
		outputError(error, opts);
	}
}

/**
 * From the hash to the receipt. The hash is printed first, on stderr: agents
 * run the CLI under a time limit shorter than a slow block, and a run killed
 * while it waits has to leave the hash behind, or it gets repeated.
 */
export async function settle(
	spinner: Spinner,
	what: string,
	hash: Hash,
	chain: ChainConfig
): Promise<TransactionReceipt> {
	spinner.info(`${what} sent: ${hash}`);
	spinner.start(`Waiting for the ${what.toLowerCase()} to confirm...`);
	return waitForSuccess(chain, hash, what);
}
