import chalk from "chalk";
import { getPortfolio, type Portfolio } from "../../services/portfolio/portfolio.js";
import { MINT } from "../../lib/brand.js";
import { runCommand } from "../../lib/cli-helpers.js";
import { formatResult, formatTable, warn, type GlobalOptions } from "../../lib/format.js";
import { formatTokens, formatUsd, paintHealthFactor } from "../defi/format.js";

const RULE = chalk.dim(`  ${"═".repeat(52)}`);

function printPortfolio(portfolio: Portfolio): void {
	const { wallet, chains, defi, totalUsd, incomplete } = portfolio;
	console.log(
		chalk.bold.hex(MINT)(`\n  Portfolio — ${wallet.slice(0, 6)}...${wallet.slice(-4)}`)
	);
	console.log(RULE);

	for (const { chain, assets } of chains) {
		console.log(chalk.bold.white(`\n  ${chain}`));
		console.log(
			formatTable(
				["Token", "Balance", "USD Value"],
				assets.map(({ symbol, balance, usdValue }) => [
					symbol,
					formatTokens(balance),
					formatUsd(usdValue),
				])
			)
		);
	}

	for (const position of defi) {
		console.log(chalk.bold.white(`\n  DeFi — ${position.protocol} (${position.chain})`));
		console.log(
			formatResult({
				supplied: formatUsd(position.suppliedUsd),
				debt: formatUsd(position.debtUsd),
				healthFactor: paintHealthFactor(position.healthFactor),
				netPosition: formatUsd(position.netUsd),
			})
		);
	}

	console.log(`\n${RULE}`);
	const total = chalk.bold.hex(MINT)(formatUsd(totalUsd));
	if (!incomplete) {
		console.log(formatResult({ totalPortfolioUsd: total }));
	} else {
		console.log(formatResult({ partialTotalUsd: total }));
		console.log(`\n${warn("This is not everything. Missing from the total:")}`);
		for (const { source, reason } of incomplete) console.log(`    ${source}: ${reason}`);
	}
	console.log();
}

export async function portfolioCommand(opts: Pick<GlobalOptions, "json">): Promise<void> {
	await runCommand(
		{ doing: "Reading every chain...", failed: "Could not read the portfolio" },
		async (spinner) => {
			const portfolio = await getPortfolio();
			if (portfolio.incomplete) spinner.warn("Portfolio loaded in part");
			else spinner.succeed("Portfolio loaded");
			return portfolio;
		},
		(portfolio) => {
			if (opts.json) console.log(JSON.stringify(portfolio, null, 2));
			else printPortfolio(portfolio);
		},
		opts
	);
}
