import "./lib/no-color.js"; // before anything that prints
import chalk from "chalk";
import { Command, CommanderError } from "commander";
import type { Hash } from "viem";
import { completionScript, shellArgument } from "./commands/system/completion.js";
import { CHAIN_NAMES, isChainName, type ChainName } from "./services/chain/constants.js";
import { validateHash } from "./services/chain/tx-status.js";
import { parseRpcUrl } from "./services/config/rpc-url.js";
import { RULE_HELP } from "./services/policy/rules.js";
import { DEFAULT_MAX_PRICE_IMPACT } from "./services/trade/pair.js";
import { BLUE, LOGO_ROW_COLORS, MINT } from "./lib/brand.js";
import { DEFAULT_SLIPPAGE } from "./lib/config.js";
import { ErrorCode, FibxError } from "./lib/errors.js";
import { outputError, type GlobalOptions } from "./lib/format.js";
import {
	MAX_SLIPPAGE_PERCENT,
	MIN_SLIPPAGE_PERCENT,
	parsePercent,
	validateAddress,
	validateAmount,
	validateSlippage,
} from "./lib/validation.js";

// Every command is imported when it runs, here and nowhere else: `fibx --help`
// and a quote should not wait for the MCP server and Aave to load.

const LOGO = [
	"  ███████╗██╗██████╗ ██╗  ██╗",
	"  ██╔════╝██║██╔══██╗╚██╗██╔╝",
	"  █████╗  ██║██████╔╝ ╚███╔╝ ",
	"  ██╔══╝  ██║██╔══██╗ ██╔██╗ ",
	"  ██║     ██║██████╔╝██╔╝ ██╗",
	"  ╚═╝     ╚═╝╚═════╝ ╚═╝  ╚═╝",
];

function banner(version: string): string {
	const logo = LOGO.map((line, i) => chalk.bold.hex(LOGO_ROW_COLORS[i] ?? MINT)(line));
	const tagline = `  v${version}  ·  Multi-chain DeFi CLI and MCP server`;
	return `\n${logo.join("\n")}\n\n${tagline}\n`;
}

const EXAMPLES = `
${chalk.bold("Quick start:")}
  $ fibx quote 0.1 ETH USDC       # price check, no wallet needed
  $ fibx auth setup               # choose how FibX signs
  $ fibx balance                  # balances on one chain (default: base)
  $ fibx trade 0.1 ETH USDC       # swap through Fibrous
  $ fibx portfolio                # every chain, in USD
  $ fibx mcp-start                # serve the same to an AI agent

  ${chalk.dim("fibx <command> --help explains each of them.")}
  ${chalk.dim("Docs:")} ${chalk.hex(BLUE)("https://docs.fibrous.finance/fibx-agent")}
`;

const examples = (...lines: string[]) =>
	`\n${chalk.bold("Examples:")}\n${lines.map((line) => `  $ ${line}`).join("\n")}`;

function chain(name: string): ChainName {
	const lower = name.toLowerCase();
	if (isChainName(lower)) return lower;
	throw new FibxError(
		ErrorCode.UNSUPPORTED_CHAIN,
		`Unsupported chain: ${name}. Supported: ${CHAIN_NAMES.join(", ")}`
	);
}

function rpcUrl(url: string): string {
	parseRpcUrl(url);
	return url;
}

function priceImpact(raw: string): number {
	const percent = parsePercent(raw, "--max-price-impact");
	if (percent <= 100) return percent;
	throw new FibxError(
		ErrorCode.VALIDATION_ERROR,
		`--max-price-impact goes up to 100 percent, which accepts any loss — got "${raw}".`
	);
}

function limit(raw: string): number {
	if (/^[1-9]\d*$/.test(raw)) return Number(raw);
	throw new FibxError(
		ErrorCode.VALIDATION_ERROR,
		`--limit must be a whole number above zero — got "${raw}".`
	);
}

/**
 * `fibx send 100 0x… "$TOKEN"` with TOKEN unset. An absent token means the
 * native coin, so this would have sent 100 ETH where 100 USDC was meant.
 */
function givenToken(text: string): string {
	if (text.trim() !== "") return text;
	throw new FibxError(
		ErrorCode.VALIDATION_ERROR,
		"The token is empty. To send the native coin, leave it out."
	);
}

/** Global options work before and after the command, so they are read with its own. */
const options = <T extends object>(command: Command) =>
	command.optsWithGlobals<T & GlobalOptions & { chain: ChainName }>();

const SLIPPAGE = [
	"-s, --slippage <percent>",
	`How far the price may still move, ${MIN_SLIPPAGE_PERCENT} to ${MAX_SLIPPAGE_PERCENT}`,
	(raw: string) => validateSlippage(parsePercent(raw, "--slippage")),
	DEFAULT_SLIPPAGE,
] as const;
const SIMULATE = ["--simulate", "Check and price it without sending anything"] as const;
const YES = ["-y, --yes", "Do not ask before an imported key is deleted"] as const;

/** Wrong arguments, as opposed to a command that ran and failed. */
const EXIT_USAGE = 2;

/** Runs one command line. How it went is in process.exitCode. */
export async function run(args: readonly string[], version: string): Promise<void> {
	// Commander fails before it has parsed --json, which may well stand after
	// the mistake.
	const json = args.includes("--json");
	const program = buildProgram(version, json);

	try {
		await program.parseAsync(args, { from: "user" });
	} catch (error) {
		if (!(error instanceof CommanderError)) {
			outputError(error, { json });
			// A command reports its own failures. What FibX throws past it is about
			// the line itself: a value that cannot be right, or two that cannot be
			// together.
			if (error instanceof FibxError) process.exitCode = EXIT_USAGE;
			return;
		}
		// Commander has printed its own, --help and --version included.
		if (error.exitCode === 0) return;
		if (json && error.code === "commander.help") {
			const message = "Name a command. Add --help for the list.";
			outputError(new FibxError(ErrorCode.VALIDATION_ERROR, message), { json });
		}
		process.exitCode = EXIT_USAGE;
	}
}

export function buildProgram(version: string, json = false): Command {
	const program = new Command("fibx");

	// Set before any command is added: each copies these from its parent.
	program
		.exitOverride()
		.showHelpAfterError("Add --help to see how it is used.")
		.configureHelp({
			showGlobalOptions: true,
			styleTitle: (title) => chalk.bold(title),
			styleSubcommandText: (text) => chalk.hex(BLUE)(text),
			styleOptionText: (text) => chalk.hex(BLUE)(text),
			styleDescriptionText: (text) => chalk.dim(text),
		})
		.configureOutput({
			outputError: (text, write) => {
				const message = text.replace(/^error: /, "").trim();
				if (!json) write(chalk.red(`✖ ${message}\n`));
				else outputError(new FibxError(ErrorCode.VALIDATION_ERROR, message), { json });
			},
		});

	program
		.description(
			"Swaps and transfers on Base, HyperEVM and Monad, and Aave on Base. Powered by Fibrous."
		)
		.version(version, "-V, --version", "Print the version")
		.option("-c, --chain <name>", `Chain to work on: ${CHAIN_NAMES.join(", ")}`, chain, "base")
		.option("--json", "Print the result as JSON", false)
		.option("--no-color", "Print without colors")
		.addHelpText("before", banner(version))
		.addHelpText("after", EXAMPLES);

	addTrading(program);
	addWallet(program);
	addAuth(program);
	addPolicy(program);
	addSystem(program, version);
	return program;
}

function addTrading(program: Command): void {
	program.commandsGroup("Trading:");

	program
		.command("quote")
		.description("Price a swap (no wallet needed)")
		.argument("<amount>", "Amount to sell", validateAmount)
		.argument("<from>", "Token to sell, symbol or address")
		.argument("<to>", "Token to buy, symbol or address")
		.option(...SLIPPAGE)
		.addHelpText(
			"after",
			examples(
				"fibx quote 0.1 ETH USDC",
				"fibx quote 1 MON USDC --chain monad",
				"fibx quote 0.01 ETH USDC --json"
			)
		)
		.action(async (amount: string, from: string, to: string, _: unknown, command: Command) => {
			const { quoteCommand } = await import("./commands/trade/quote.js");
			await quoteCommand(amount, from, to, options<{ slippage: number }>(command));
		});

	program
		.command("trade")
		.alias("swap")
		.description("Swap tokens, approval included")
		.argument("<amount>", "Amount to sell", validateAmount)
		.argument("<from>", "Token to sell, symbol or address")
		.argument("<to>", "Token to buy, symbol or address")
		.option(...SLIPPAGE)
		.option(
			"--min-received <amount>",
			"Never accept less than this, e.g. what `fibx quote` said",
			validateAmount
		)
		.option(
			"--max-price-impact <percent>",
			`Value the swap may lose to thin liquidity (default: ${DEFAULT_MAX_PRICE_IMPACT}; 100 accepts any)`,
			priceImpact
		)
		.option(
			"--approve-max",
			"Give the router an unlimited allowance instead of the exact amount",
			false
		)
		.option(...SIMULATE, false)
		.addHelpText(
			"after",
			examples(
				"fibx trade 0.1 ETH USDC",
				"fibx trade 100 USDC WETH --slippage 1",
				"fibx trade 0.5 ETH DAI --simulate"
			)
		)
		.action(async (amount: string, from: string, to: string, _: unknown, command: Command) => {
			const { tradeCommand } = await import("./commands/trade/swap.js");
			await tradeCommand(amount, from, to, options<{ slippage: number }>(command));
		});

	program
		.command("tokens")
		.description("List the tokens a chain supports")
		.argument("[query]", "Only those with this in their symbol, name or address")
		.addHelpText("after", examples("fibx tokens", "fibx tokens usd --chain monad"))
		.action(async (query: string | undefined, _: unknown, command: Command) => {
			const { tokensCommand } = await import("./commands/trade/tokens.js");
			await tokensCommand(query, options(command));
		});

	program
		.command("aave")
		.description("Aave V3 on Base: status, markets, supply, borrow, repay, withdraw")
		.argument("<action>", "status, markets, supply, borrow, repay or withdraw")
		.argument("[amount]", "Amount, or 'max' to repay or withdraw everything")
		.argument("[token]", "Token symbol or address")
		.option(...SIMULATE, false)
		.option("--accept-risk", "Go below the health factor FibX otherwise stops at", false)
		.addHelpText(
			"after",
			examples(
				"fibx aave status",
				"fibx aave markets",
				"fibx aave supply 1 ETH --simulate",
				"fibx aave borrow 500 USDC",
				"fibx aave repay max USDC",
				"fibx aave withdraw max ETH"
			)
		)
		.action(
			async (
				action: string,
				amount: string | undefined,
				token: string | undefined,
				_: unknown,
				command: Command
			) => {
				const { aaveCommand } = await import("./commands/defi/aave.js");
				await aaveCommand(action, amount, token, options(command));
			}
		);
}

function addWallet(program: Command): void {
	program.commandsGroup("Wallet:");

	program
		.command("balance")
		.description("Show balances on one chain")
		.addHelpText("after", examples("fibx balance", "fibx balance --chain hyperevm --json"))
		.action(async (_: unknown, command: Command) => {
			const { balanceCommand } = await import("./commands/wallet/balance.js");
			await balanceCommand(options(command));
		});

	program
		.command("portfolio")
		.description("Show every chain and Aave in USD (ignores --chain)")
		.addHelpText("after", examples("fibx portfolio", "fibx portfolio --json"))
		.action(async (_: unknown, command: Command) => {
			const { portfolioCommand } = await import("./commands/portfolio/index.js");
			await portfolioCommand(options(command));
		});

	program
		.command("send")
		.description("Send the native coin or a token")
		.argument("<amount>", "Amount to send", validateAmount)
		.argument("<recipient>", "The full 0x address", validateAddress)
		.argument(
			"[token]",
			"Token symbol or address (default: the chain's native coin)",
			givenToken
		)
		.option(...SIMULATE, false)
		.addHelpText(
			"after",
			examples(
				"fibx send 0.1 0xRecipient...",
				"fibx send 100 0xRecipient... USDC --simulate",
				"fibx send 0.5 0xRecipient... --chain monad"
			)
		)
		.action(
			async (
				amount: string,
				recipient: string,
				token: string | undefined,
				_: unknown,
				command: Command
			) => {
				const { sendCommand } = await import("./commands/wallet/send.js");
				await sendCommand(amount, recipient, token, options(command));
			}
		);

	program
		.command("tx-status")
		.description("Look up a transaction, waiting if it is still pending")
		.argument("<hash>", "Transaction hash (0x...)", validateHash)
		.addHelpText("after", examples("fibx tx-status 0xabc...def --chain monad"))
		.action(async (hash: Hash, _: unknown, command: Command) => {
			const { txStatusCommand } = await import("./commands/chain/transaction.js");
			await txStatusCommand(hash, options(command));
		});

	program
		.command("history")
		.description("List what FibX signed on this machine")
		.option("-n, --limit <count>", "How many, newest first", limit, 20)
		.addHelpText("after", examples("fibx history", "fibx history --chain base -n 100 --json"))
		.action(async (_: unknown, command: Command) => {
			const { historyCommand } = await import("./commands/wallet/history.js");
			const given = options<{ limit: number }>(command);
			// The default chain means "not said" here: a history covers them all.
			const chosen = command.parent?.getOptionValueSource("chain") !== "default";
			await historyCommand({ ...given, chain: chosen ? given.chain : undefined });
		});

	program
		.command("approvals")
		.description("Show what Fibrous and Aave may still take from the wallet")
		.addHelpText("after", examples("fibx approvals", "fibx approvals --chain monad"))
		.action(async (_: unknown, command: Command) => {
			const { approvalsCommand } = await import("./commands/wallet/approvals.js");
			await approvalsCommand(options(command));
		});

	program
		.command("revoke")
		.description("Take a token approval back")
		.argument("<token>", "Token symbol or address")
		.option("--spender <address>", "Another contract than the ones FibX uses", validateAddress)
		.option(...SIMULATE, false)
		.addHelpText("after", examples("fibx revoke USDC", "fibx revoke USDC --spender 0xOther..."))
		.action(async (token: string, _: unknown, command: Command) => {
			const { revokeCommand } = await import("./commands/wallet/approvals.js");
			await revokeCommand(token, options(command));
		});

	program
		.command("address")
		.description("Print the wallet's address")
		.action(async (_: unknown, command: Command) => {
			const { addressCommand } = await import("./commands/wallet/address.js");
			addressCommand(options(command));
		});

	program
		.command("wallets")
		.description("Show the active wallet and how it signs")
		.action(async (_: unknown, command: Command) => {
			const { walletsCommand } = await import("./commands/wallet/list.js");
			walletsCommand(options(command));
		});
}

function addAuth(program: Command): void {
	program.commandsGroup("Signing:");
	const auth = program.command("auth").description("Choose which wallet FibX signs with");

	auth.command("setup")
		.description("Choose how FibX signs, with the trade-offs explained")
		.action(async (_: unknown, command: Command) => {
			const { authSetupCommand } = await import("./commands/auth/setup.js");
			await authSetupCommand(options(command));
		});

	auth.command("connect")
		.description("Use your own wallet over WalletConnect: you approve each transaction")
		.option(...YES)
		.addHelpText("after", examples("fibx auth connect", "fibx auth connect --json"))
		.action(async (_: unknown, command: Command) => {
			const { authConnectCommand } = await import("./commands/auth/connect.js");
			await authConnectCommand(options(command));
		});

	auth.command("login")
		.description("Get a one-time code for a wallet held by Privy: signs unattended")
		.argument("<email>", "Where to send the code")
		.addHelpText("after", examples("fibx auth login user@example.com"))
		.action(async (email: string, _: unknown, command: Command) => {
			const { authLoginCommand } = await import("./commands/auth/login.js");
			await authLoginCommand(email, options(command));
		});

	auth.command("verify")
		.description("Finish `auth login` with the code")
		.argument("<email>", "The address the code went to")
		.argument("<code>", "The code")
		.option(...YES)
		.addHelpText("after", examples("fibx auth verify user@example.com 123456"))
		.action(async (email: string, code: string, _: unknown, command: Command) => {
			const { authVerifyCommand } = await import("./commands/auth/verify.js");
			await authVerifyCommand(email, code, options(command));
		});

	auth.command("import")
		.description("Keep a private key on this machine: signs unattended")
		.option("--stdin", "Read the key from standard input instead of asking")
		.option(...YES)
		.addHelpText("after", examples("fibx auth import", "fibx auth import --stdin < key.txt"))
		.action(async (_: unknown, command: Command) => {
			const { authImportCommand } = await import("./commands/auth/import.js");
			await authImportCommand(options(command));
		});

	auth.command("logout")
		.description("End the session, and the WalletConnect pairing with it")
		.option(...YES)
		.action(async (_: unknown, command: Command) => {
			const { logoutCommand } = await import("./commands/auth/logout.js");
			await logoutCommand(options(command));
		});
}

const POLICY_NOTES = `
${chalk.bold("Rules:")}
  expiry <YYYY-MM-DD>               Nothing is signed from the start of that day, UTC
  allowedChains <list>              The only chains to sign on
  maxSlippage <percent>             The widest slippage a swap may be signed with
  <chain>.maxValue <amount>         Native coin one transaction may carry
  <chain>.dailyValue <amount>       Native coin a rolling 24 hours may carry
  <chain>.maxFee <amount>           Network fee one transaction may cost
  <chain>.maxToken.<token> <n>      Tokens one transaction may move or approve
  <chain>.dailyToken.<token> <n>    Tokens a rolling 24 hours may move
  <chain>.allowedRecipients <list>  Who may receive coins and tokens
  <chain>.allowedDestinations <list>
                                    The addresses a transaction may be sent to. For a token
                                    that is its contract, so this does not limit who gets it:
                                    use allowedRecipients for that
`;

function addPolicy(program: Command): void {
	const policy = program
		.command("policy")
		.description("Limit what FibX may sign, whichever wallet is in use");

	policy
		.command("show")
		.description("Print the limits, and what is used of the daily ones")
		.action(async (_: unknown, command: Command) => {
			const { policyShowCommand } = await import("./commands/policy/index.js");
			policyShowCommand(options(command));
		});

	policy
		.command("set")
		.description("Set one limit")
		.argument("<rule>", RULE_HELP)
		.argument("<value>", "The limit; comma-separated for a list")
		.addHelpText("after", POLICY_NOTES)
		.addHelpText(
			"after",
			examples(
				"fibx policy set base.dailyValue 0.05",
				"fibx policy set base.dailyToken.USDC 200",
				"fibx policy set base.allowedRecipients 0xAbC...,0xDeF...",
				"fibx policy set allowedChains base,monad"
			)
		)
		.action(async (rule: string, value: string, _: unknown, command: Command) => {
			const { policySetCommand } = await import("./commands/policy/index.js");
			await policySetCommand(rule, value, options(command));
		});

	policy
		.command("clear")
		.description("Remove one limit, or all of them")
		.argument("[rule]", "The rule to remove; without it the whole policy goes")
		.option("-y, --yes", "Do not ask before the whole policy is removed")
		.action(async (rule: string | undefined, _: unknown, command: Command) => {
			const { policyClearCommand } = await import("./commands/policy/index.js");
			await policyClearCommand(rule, options(command));
		});
}

function addSystem(program: Command, version: string): void {
	program.commandsGroup("System:");

	program
		.command("mcp-start")
		.description("Serve FibX to an AI agent over MCP (stdio)")
		.option("--read-only", "Offer only the tools that change nothing")
		.addHelpText(
			"after",
			`
Add it to the agent's MCP configuration:

  {
    "mcpServers": {
      "fibx": { "command": "npx", "args": ["-y", "fibx", "mcp-start"] }
    }
  }

Guide: https://github.com/Fibrous-Finance/fibx/blob/main/MCP.md`
		)
		.action(async (_: unknown, command: Command) => {
			const { startMcpServer } = await import("./mcp/server.js");
			await startMcpServer({ version, ...options<{ readOnly?: boolean }>(command) });
		});

	program
		.command("status")
		.description("Show the session and whether Fibrous answers")
		.addHelpText("after", examples("fibx status --chain monad"))
		.action(async (_: unknown, command: Command) => {
			const { statusCommand } = await import("./commands/system/status.js");
			await statusCommand(options(command));
		});

	program
		.command("doctor")
		.description("Check the installation, files, session, policy and every endpoint")
		.addHelpText("after", examples("fibx doctor", "fibx doctor --json"))
		.action(async (_: unknown, command: Command) => {
			const { doctorCommand } = await import("./commands/system/doctor.js");
			await doctorCommand(version, options(command));
		});

	const config = program.command("config").description("Choose the RPC endpoint of a chain");

	config
		.command("list")
		.description("List the custom endpoints")
		.action(async (_: unknown, command: Command) => {
			const { listConfigCommand } = await import("./commands/config/index.js");
			listConfigCommand(options(command));
		});

	config
		.command("get-rpc")
		.description("Show which endpoint a chain uses")
		.argument("<chain>", CHAIN_NAMES.join(", "), chain)
		.action(async (name: string, _: unknown, command: Command) => {
			const { getRpcCommand } = await import("./commands/config/index.js");
			getRpcCommand(name, options(command));
		});

	config
		.command("set-rpc")
		.description("Use your own endpoint for a chain, instead of the built-in ones")
		.argument("<chain>", CHAIN_NAMES.join(", "), chain)
		.argument("<url>", "HTTPS URL (http:// only for localhost)", rpcUrl)
		.addHelpText("after", examples("fibx config set-rpc base https://my-rpc.example.com"))
		.action(async (name: string, url: string, _: unknown, command: Command) => {
			const { setRpcCommand } = await import("./commands/config/index.js");
			await setRpcCommand(name, url, options(command));
		});

	config
		.command("reset-rpc")
		.description("Go back to the built-in endpoints")
		.argument("[chain]", "Without it, every chain is reset", chain)
		.action(async (name: string | undefined, _: unknown, command: Command) => {
			const { resetRpcCommand } = await import("./commands/config/index.js");
			resetRpcCommand(name, options(command));
		});

	program
		.command("completion")
		.description("Print a completion script for your shell")
		.addArgument(shellArgument)
		.addHelpText(
			"after",
			examples(
				`echo 'eval "$(fibx completion zsh)"' >> ~/.zshrc`,
				`echo 'eval "$(fibx completion bash)"' >> ~/.bashrc`,
				"fibx completion fish > ~/.config/fish/completions/fibx.fish"
			)
		)
		.action((shell: "bash" | "zsh" | "fish") => {
			console.log(completionScript(program, shell));
		});
}
