import { ErrorCode, FibxError } from "../../lib/errors.js";
import { configService } from "../config/config.js";
import { type Address, type Chain, defineChain } from "viem";
import { base } from "viem/chains";
import { baseRouterAbi } from "../fibrous/abi/base.js";
import { standardRouterAbi } from "../fibrous/abi/standard.js";

const hyperevm = defineChain({
	id: 999,
	name: "HyperEVM",
	nativeCurrency: { name: "Hyperliquid", symbol: "HYPE", decimals: 18 },
	rpcUrls: {
		default: { http: ["https://rpc.hyperliquid.xyz/evm"] },
	},
	blockExplorers: {
		default: {
			name: "HyperEVM Scan",
			url: "https://hyperevmscan.io",
			apiUrl: "https://hyperevmscan.io/api",
		},
	},
	contracts: {
		multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" },
	},
	testnet: false,
});

const monad = defineChain({
	id: 143,
	name: "Monad Mainnet",
	nativeCurrency: { name: "Monad", symbol: "MON", decimals: 18 },
	rpcUrls: {
		default: { http: ["https://rpc-mainnet.monadinfra.com"] },
	},
	blockExplorers: {
		default: {
			name: "Monad Vision",
			url: "https://monadvision.com",
			apiUrl: "https://monadvision.com/api",
		},
	},
	contracts: {
		multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" },
	},
	testnet: false,
});

/** The same deployment on every chain Fibrous serves here. */
const FIBROUS_ROUTER: Address = "0x274602a953847d807231d2370072f5f4e4594b44";

const NATIVE_PLACEHOLDER: Address = "0x0000000000000000000000000000000000000000";

export interface ChainConfig {
	id: number;
	name: ChainName;
	nativeSymbol: string;
	viemChain: Chain;
	/**
	 * Tried in order: the next answers when one is down or rate limiting. A
	 * custom URL replaces the whole list, because whoever set one chose who sees
	 * their addresses.
	 */
	rpcUrls: readonly string[];
	nativeTokenAddress: Address;
	wrappedNativeAddress: Address;
	/** Circle's own: https://developers.circle.com/stablecoins/usdc-contract-addresses */
	usdcAddress: Address;
	fibrousNetwork: string;
	routerAbi: typeof baseRouterAbi | typeof standardRouterAbi;
	/**
	 * The Fibrous router this chain's swaps go to. The route API names a
	 * router in every response, and that address becomes both the ERC-20
	 * spender (unlimited with --approve-max) and the transaction target, so a
	 * response naming any other address is refused rather than trusted.
	 * Matches Fibrous's own trading app and the live API on 2026-11-17.
	 */
	routerAddress: Address;
	/**
	 * Headroom over eth_estimateGas, in percent. A pool can cross one more tick
	 * between the estimate and the block, or while someone looks for their phone:
	 * on 2026-12-23, one real swap in three needed more within two minutes, by up
	 * to 56% on Base, 25% on HyperEVM and 2% on Monad. Unused gas is refunded on
	 * the first two, though a high limit is harder to fit into a HyperEVM block;
	 * Monad charges the limit itself, so its margin is what it costs.
	 */
	gasMargin: number;
	/**
	 * What a block takes, where a large swap comes near it. More has to wait for
	 * one of HyperEVM's big blocks, which an account must have asked for:
	 * https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm/dual-block-architecture
	 */
	blockGas?: bigint;
	/**
	 * The most one transaction may pay the network, in native units, unless the
	 * policy's `maxFee` says otherwise. The fee is the RPC's word: without a
	 * ceiling, a hostile or broken one can burn the balance as gas under a
	 * `value` of zero. Set far above a normal swap's fee, at a few dollars.
	 */
	maxFee: string;
	/** What "use the whole balance" leaves behind to pay for the transaction, in native units. */
	nativeReserve: string;
}

/**
 * What FibX offers, one entry per chain. The MCP tool schemas derive their
 * `chain` enum from this, so adding a chain here surfaces it everywhere and
 * removing one withdraws it everywhere.
 *
 * A literal, because the MCP enum and the policy schema need the tuple type.
 */
export const CHAIN_NAMES = ["base", "hyperevm", "monad"] as const;
export type ChainName = (typeof CHAIN_NAMES)[number];

export function isChainName(name: string): name is ChainName {
	return (CHAIN_NAMES as readonly string[]).includes(name);
}

/** Built-in connection details. Use getChainConfig, which applies the user's own RPC. */
export const SUPPORTED_CHAINS: Record<ChainName, ChainConfig> = {
	base: {
		id: 8453,
		name: "base",
		nativeSymbol: "ETH",
		viemChain: base,
		rpcUrls: [
			"https://mainnet.base.org",
			"https://base.drpc.org",
			"https://base-rpc.publicnode.com",
		],
		nativeTokenAddress: NATIVE_PLACEHOLDER,
		wrappedNativeAddress: "0x4200000000000000000000000000000000000006",
		usdcAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
		fibrousNetwork: "base",
		routerAbi: baseRouterAbi,
		routerAddress: FIBROUS_ROUTER,
		gasMargin: 50,
		maxFee: "0.005",
		nativeReserve: "0.0001",
	},
	hyperevm: {
		id: 999,
		name: "hyperevm",
		nativeSymbol: "HYPE",
		viemChain: hyperevm,
		rpcUrls: [
			"https://rpc.hyperliquid.xyz/evm",
			"https://hyperliquid.drpc.org",
			"https://rpc.hypurrscan.io",
		],
		nativeTokenAddress: NATIVE_PLACEHOLDER,
		wrappedNativeAddress: "0x5555555555555555555555555555555555555555",
		usdcAddress: "0xb88339CB7199b77E23DB6E890353E22632Ba630f",
		fibrousNetwork: "hyperevm",
		routerAbi: standardRouterAbi,
		routerAddress: FIBROUS_ROUTER,
		gasMargin: 30,
		blockGas: 3_000_000n,
		maxFee: "0.2",
		nativeReserve: "0.005",
	},
	monad: {
		id: 143,
		name: "monad",
		nativeSymbol: "MON",
		viemChain: monad,
		rpcUrls: [
			"https://rpc-mainnet.monadinfra.com",
			"https://rpc.monad.xyz",
			"https://monad-mainnet.drpc.org",
		],
		nativeTokenAddress: NATIVE_PLACEHOLDER,
		wrappedNativeAddress: "0x3bd359c1119da7da1d913d1c4d2b7c461115433a",
		usdcAddress: "0x754704Bc059F8C67012fEd69BC8A327a5aafb603",
		fibrousNetwork: "monad",
		routerAbi: standardRouterAbi,
		routerAddress: FIBROUS_ROUTER,
		gasMargin: 5,
		maxFee: "50",
		nativeReserve: "1",
	},
};

export function getChainConfig(network: string): ChainConfig {
	const name = network.toLowerCase();
	if (!isChainName(name)) {
		throw new FibxError(
			ErrorCode.UNSUPPORTED_CHAIN,
			`Unsupported chain: ${network}. Supported: ${CHAIN_NAMES.join(", ")}`
		);
	}

	const config = SUPPORTED_CHAINS[name];
	const customRpc = configService.getRpcUrl(name);
	return customRpc ? { ...config, rpcUrls: [customRpc] } : config;
}

/** Looks a transaction up. With its chain: on another one the answer is "never sent". */
export function txStatusCommand(chain: ChainConfig, hash: string): string {
	return `fibx tx-status ${hash}${chain.name === "base" ? "" : ` --chain ${chain.name}`}`;
}

export function explorerTxUrl(chain: ChainConfig, hash: string): string | undefined {
	const url = chain.viemChain.blockExplorers?.default.url;
	return url ? `${url}/tx/${hash}` : undefined;
}
