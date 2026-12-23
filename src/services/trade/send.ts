import type { Address, Hash } from "viem";
import { requireSession } from "../auth/session.js";
import { explorerTxUrl, getChainConfig, type ChainConfig } from "../chain/constants.js";
import { encodeTransfer } from "../chain/erc20.js";
import { createSigner, type TxRequest } from "../chain/signer.js";
import { previewTransactions, type Preview } from "../chain/simulate.js";
import { resolveVerifiedToken } from "../fibrous/tokens.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { parseAmount } from "../../lib/parseAmount.js";
import { validateAddress, validateAmount } from "../../lib/validation.js";

/** The one transfer flow behind `fibx send` and the `send_tokens` tool. */

export interface SendRequest {
	amount: string;
	recipient: string;
	/** Symbol or address. The chain's own coin when absent. */
	token?: string;
	chain: string;
	simulate?: boolean;
	signal?: AbortSignal;
}

interface SendCommon {
	chain: ChainConfig;
	symbol: string;
	amount: string;
	recipient: Address;
}

export type SendOutcome =
	| (SendCommon & Preview & { simulated: true })
	| (SendCommon & { simulated: false; hash: Hash; explorer?: string });

export async function executeSend(request: SendRequest): Promise<SendOutcome> {
	const { amount, simulate, signal } = request;
	validateAmount(amount);
	const recipient = validateAddress(request.recipient);
	const chain = getChainConfig(request.chain);
	const session = requireSession();

	const asset = await resolveAsset(request.token, chain);
	assertNotLost(recipient, asset, chain);
	const units = parseAmount(amount, asset.decimals);
	const tx: TxRequest = asset.token
		? { to: asset.token, data: encodeTransfer(recipient, units) }
		: { to: recipient, value: units };

	const signer = await createSigner(session, chain);
	const common = { chain, symbol: asset.symbol, amount, recipient };
	if (simulate) {
		return { ...common, simulated: true, ...(await previewTransactions(signer, [tx])) };
	}
	const hash = await signer.send(tx, { signal });
	return { ...common, simulated: false, hash, explorer: explorerTxUrl(chain, hash) };
}

interface TransferAsset {
	/** Absent for the chain's own coin. */
	token?: Address;
	symbol: string;
	decimals: number;
}

async function resolveAsset(token: string | undefined, chain: ChainConfig): Promise<TransferAsset> {
	const native = { symbol: chain.nativeSymbol, decimals: 18 };
	if (token === undefined || token.toUpperCase() === chain.nativeSymbol) return native;
	const { address, symbol, decimals } = await resolveVerifiedToken(token, chain);
	return address === chain.nativeTokenAddress ? native : { token: address, symbol, decimals };
}

/** The addresses people paste by mistake, from which nothing comes back. */
function assertNotLost(recipient: Address, asset: TransferAsset, chain: ChainConfig): void {
	const is = (address: string | undefined) => address?.toLowerCase() === recipient.toLowerCase();
	const what = is(chain.nativeTokenAddress)
		? "the zero address"
		: is(asset.token)
			? `the ${asset.symbol} contract itself`
			: is(chain.routerAddress)
				? "the Fibrous router"
				: asset.token && is(chain.wrappedNativeAddress)
					? "the wrapped-token contract"
					: null;
	if (!what) return;
	throw new FibxError(
		ErrorCode.INVALID_ADDRESS,
		`${recipient} is ${what}. Anything sent there is lost, so FibX does not send to it.`
	);
}
