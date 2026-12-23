import chalk from "chalk";
import { runChecks, withoutHome, type Check } from "../../services/doctor.js";
import { MINT } from "../../lib/brand.js";
import { paths } from "../../lib/config.js";
import { runCommand } from "../../lib/cli-helpers.js";
import { outputResult, type GlobalOptions } from "../../lib/format.js";

const MARK: Record<Check["status"], string> = {
	ok: chalk.hex(MINT)("✔"),
	warn: chalk.yellow("⚠"),
	fail: chalk.red("✖"),
};

/** Exits 1 when something is broken, so a script can ask before it relies on FibX. */
export async function doctorCommand(
	version: string,
	opts: Pick<GlobalOptions, "json">
): Promise<void> {
	await runCommand(
		{ doing: "Checking...", failed: "Could not run the checks" },
		() => runChecks(version),
		(checks) => {
			const healthy = checks.every(({ status }) => status !== "fail");
			if (!healthy) process.exitCode = 1;
			if (opts.json) {
				outputResult(
					{
						ok: healthy,
						version,
						node: process.version,
						platform: `${process.platform}-${process.arch}`,
						configDir: withoutHome(paths.config),
						checks,
					},
					opts
				);
				return;
			}
			const width = Math.max(...checks.map(({ name }) => name.length)) + 2;
			console.log();
			for (const { name, status, detail } of checks) {
				console.log(`  ${MARK[status]} ${name.padEnd(width)}${chalk.dim(detail)}`);
			}
			console.log();
		},
		opts
	);
}
