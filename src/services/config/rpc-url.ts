import { ErrorCode, FibxError } from "../../lib/errors.js";
import type { ChainConfig } from "../chain/constants.js";
import { getPublicClient } from "../chain/rpc.js";
import { configService } from "./config.js";

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];

/**
 * False for plain HTTP to another machine: balances, gas prices and receipts are
 * whatever an endpoint says, and anyone on the path could answer for this one.
 */
export const isPrivateRpc = ({ protocol, hostname }: URL): boolean =>
	protocol === "https:" || (protocol === "http:" && LOOPBACK.includes(hostname));

export function parseRpcUrl(url: string): URL {
	if (!URL.canParse(url)) throw new FibxError(ErrorCode.VALIDATION_ERROR, "That is not a URL.");
	const parsed = new URL(url);
	if (isPrivateRpc(parsed)) return parsed;
	throw new FibxError(
		ErrorCode.VALIDATION_ERROR,
		"An RPC URL must start with https://. Plain http:// is only accepted for localhost."
	);
}

/**
 * Saves a custom RPC after asking it which chain it is: one that serves another
 * would report a Base balance as MON.
 */
export async function setCustomRpc(chain: ChainConfig, url: string): Promise<void> {
	const { host } = parseRpcUrl(url);

	let chainId: number;
	try {
		chainId = await getPublicClient({ ...chain, rpcUrls: [url] }).getChainId();
	} catch (error) {
		throw new FibxError(
			ErrorCode.RPC_ERROR,
			`${host} did not answer as an Ethereum RPC, so it was not saved.`,
			undefined,
			{ cause: error }
		);
	}
	if (chainId !== chain.id) {
		throw new FibxError(
			ErrorCode.VALIDATION_ERROR,
			`${host} serves chain ${chainId}, not ${chain.name} (${chain.id}), so it was not saved.`
		);
	}
	configService.setRpcUrl(chain.name, url);
}
