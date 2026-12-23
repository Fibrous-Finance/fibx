import chalk from "chalk";
import { CHAIN_NAMES, getChainConfig, SUPPORTED_CHAINS } from "../../services/chain/constants.js";
import { configService } from "../../services/config/config.js";
import { setCustomRpc } from "../../services/config/rpc-url.js";
import { runCommand } from "../../lib/cli-helpers.js";
import { outputError, outputResult, success, warn, type GlobalOptions } from "../../lib/format.js";

type JsonOption = Pick<GlobalOptions, "json">;

export async function setRpcCommand(name: string, url: string, opts: JsonOption): Promise<void> {
	await runCommand(
		{ doing: "Asking the endpoint which chain it serves...", failed: "RPC not changed" },
		async () => {
			const chain = getChainConfig(name);
			await setCustomRpc(chain, url);
			return chain.name;
		},
		(chain) => {
			if (opts.json) outputResult({ ok: true, chain, url }, opts);
			else console.log(success(`${chain} now goes through ${url}`));
		},
		opts
	);
}

export function getRpcCommand(name: string, opts: JsonOption): void {
	try {
		const chain = getChainConfig(name).name;
		const custom = configService.getRpcUrl(chain);
		const builtIn = SUPPORTED_CHAINS[chain].rpcUrls;
		if (opts.json) {
			outputResult({ chain, url: custom ?? builtIn[0], custom: !!custom, builtIn }, opts);
			return;
		}
		console.log(custom ? `${chalk.bold("Custom:")} ${custom}` : chalk.bold("Built-in:"));
		for (const url of builtIn) console.log(custom ? chalk.dim(`  unused: ${url}`) : `  ${url}`);
	} catch (error) {
		outputError(error, opts);
	}
}

export function listConfigCommand(opts: JsonOption): void {
	try {
		const { rpcUrls } = configService.getConfig();
		// A file can still hold a chain FibX has since dropped.
		const custom = CHAIN_NAMES.flatMap((name) => {
			const url = rpcUrls[name];
			return url ? [[name, url] as const] : [];
		});
		if (opts.json) {
			outputResult({ rpcUrls: Object.fromEntries(custom) }, opts);
			return;
		}
		console.log(chalk.bold("\n  Custom RPCs"));
		if (custom.length === 0)
			console.log(chalk.dim("  None. Every chain uses its built-in list."));
		for (const [name, url] of custom) console.log(`    ${name.padEnd(12)} ${url}`);
		console.log();
	} catch (error) {
		outputError(error, opts);
	}
}

export function resetRpcCommand(name: string | undefined, opts: JsonOption): void {
	try {
		const chain = name === undefined ? undefined : getChainConfig(name).name;
		const changed = chain ? configService.resetRpcUrl(chain) : configService.resetAll();

		if (opts.json) outputResult({ ok: true, changed, ...(chain ? { chain } : {}) }, opts);
		else if (!changed) console.log(warn("No custom RPC was set. Nothing to reset."));
		else console.log(success(`${chain ?? "Every chain"} is back on the built-in endpoints.`));
	} catch (error) {
		outputError(error, opts);
	}
}
