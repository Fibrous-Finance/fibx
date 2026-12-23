import { join } from "node:path";
import { z } from "zod";
import { paths } from "../../lib/config.js";
import { ErrorCode, FibxError } from "../../lib/errors.js";
import { errnoOf, readPrivateFile, writePrivateFile } from "../../lib/files.js";

const configSchema = z.object({
	/** Chain name to URL. */
	rpcUrls: z.record(z.string(), z.string()).default({}),
});

export type Config = z.infer<typeof configSchema>;

const configPath = () => join(paths.config, "config.json");

/**
 * Read on every use: the file is tiny, and the MCP server must notice when the
 * CLI beside it drops an endpoint.
 *
 * A damaged file is an error rather than an empty config. Whoever set an RPC
 * chose who sees their addresses, and quietly going back to the public ones
 * undoes that.
 */
function load(): Config {
	try {
		return configSchema.parse(JSON.parse(readPrivateFile(configPath())));
	} catch (error) {
		if (errnoOf(error) === "ENOENT") return { rpcUrls: {} };
		throw new FibxError(
			ErrorCode.VALIDATION_ERROR,
			`The configuration at ${configPath()} cannot be read. Fix the file, or run \`fibx config reset-rpc\` to go back to the built-in endpoints.`,
			undefined,
			{ cause: error }
		);
	}
}

/** Written like the secrets beside it: an RPC URL usually carries an API key. */
function save(config: Config): void {
	writePrivateFile(configPath(), JSON.stringify(config, null, 2));
}

export const configService = {
	getConfig: load,

	getRpcUrl(chain: string): string | undefined {
		return load().rpcUrls[chain];
	},

	setRpcUrl(chain: string, url: string): void {
		save({ rpcUrls: { ...load().rpcUrls, [chain]: url } });
	},

	/** True when there was a custom endpoint to drop. */
	resetRpcUrl(chain: string): boolean {
		const { [chain]: removed, ...rpcUrls } = load().rpcUrls;
		if (removed === undefined) return false;
		save({ rpcUrls });
		return true;
	},

	/** The same for every chain. */
	resetAll(): boolean {
		let changed = true;
		try {
			changed = Object.keys(load().rpcUrls).length > 0;
		} catch {
			// Damaged, and this is the way out of that.
		}
		if (changed) save({ rpcUrls: {} });
		return changed;
	},
};
