# FibX

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-fibrous-finance-fibx-e59c1ec9/badge.svg)](https://www.tensorblock.co/mcp/servers/github-fibrous-finance-fibx-e59c1ec9)

Swaps and transfers on **Base, HyperEVM and Monad**, and Aave V3 on Base, from a terminal or from an AI agent. Prices and routes come from [Fibrous](https://fibrous.finance). You sign with your own wallet over WalletConnect, with a wallet held by [Privy](https://privy.io), or with a key on your machine, and a policy file you own limits what any of the three may sign.

[![CI](https://github.com/Fibrous-Finance/fibx/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Fibrous-Finance/fibx/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/fibx)](https://www.npmjs.com/package/fibx)

```bash
npx fibx quote 0.1 ETH USDC     # no wallet, no sign-up
```

- **One command line, one MCP server, one package.** What `fibx` does in a terminal, `fibx mcp-start` offers to Claude, Cursor and any other MCP client, with the same checks.
- **An app inside the chat.** Hosts that render [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview), such as Claude Desktop, show your wallet and a swap form. The model opens it; you press Swap.
- **Limits that see the money.** Caps per transaction and per day, in the native coin and in tokens, allowed recipients, chains, slippage and fees. Over MCP, an agent can tighten them and cannot loosen them.
- **No runtime dependencies.** One bundled file, so `npx fibx` starts at once and nothing else is installed.

## Install

```bash
npx fibx status          # run it without installing
npm install -g fibx      # or install it
```

Needs Node.js 20.17+, 22.13+ or 24+. `fibx doctor` checks the installation, and `fibx completion zsh` (or `bash`, `fish`) prints a completion script.

To update, run `npm install -g fibx@latest` and restart your MCP client, which keeps running the version it started. `npx fibx` picks up a new release by itself, except where FibX is installed globally: then it runs that one.

## First swap

```bash
npx fibx auth setup                 # 1. choose how FibX signs
npx fibx address                    # 2. fund this address, unless it is a wallet you already use
npx fibx trade 0.01 ETH USDC        # 3. swap
```

Add `--simulate` to `trade`, `send`, `aave` or `revoke` to check and price a transaction without sending it.

## Choosing how FibX signs

`fibx auth setup` asks. The three paths differ on one thing:

| Path                | Who holds the key | Works while you are away   | What limits it                                                                                                           |
| ------------------- | ----------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `fibx auth connect` | your own wallet   | no: you approve every time | you, on your phone, and the policy you set                                                                               |
| `fibx auth login`   | Privy             | yes, for 7 days at a time  | [Privy's server-side policy](https://github.com/Fibrous-Finance/fibx-server#wallet-policy-privy-signing-layer) and yours |
| `fibx auth import`  | this machine      | yes                        | **only the policy you set**                                                                                              |

Keeping your own wallet _and_ having FibX act unattended needs ERC-7715, which wallets do not yet offer over WalletConnect.

**Your own wallet.** `auth connect` shows a QR code; scan it with MetaMask, Rabby, Rainbow or another WalletConnect wallet. The chain you trade on has to be in that wallet when you pair. With `--json` the output is one JSON document per line: `{"uri":"wc:…"}` first, the result once the wallet answers. FibX ships a shared WalletConnect project id; if its quota runs out, create your own at [dashboard.reown.com](https://dashboard.reown.com) and set `FIBX_WC_PROJECT_ID`.

**Privy.** `auth login you@example.com` sends a code, `auth verify you@example.com <code>` finishes. FibX talks to a hosted [fibx-server](https://github.com/Fibrous-Finance/fibx-server); set `FIBX_API_URL` to use your own. Nothing else in FibX uses it. On the hosted server one transaction can carry at most 0.5 ETH, 25 HYPE or 500 MON. An older wallet gets that limit the next time you sign in; until then only your own policy limits it.

**A private key.** `auth import` asks for it, or reads it with `--stdin`; it is never an argument. It is encrypted with AES-256-GCM under a key file next to it, or under `FIBX_SESSION_SECRET` if you set one. Whoever can read your files can use the wallet, so set a policy and keep only what you would put in a pocket.

Signing in another way replaces the session and ends its pairing. When that would delete an imported key, FibX asks first (`--yes` answers for a script). `fibx auth logout` ends the session.

## Signing policy

Without a policy, FibX signs what it is asked to. With one, every transaction is checked before it is signed, whichever wallet is in use and whether a person or an agent asked:

```bash
fibx policy set base.dailyValue 0.05             # at most 0.05 ETH in 24 hours
fibx policy set base.dailyToken.USDC 200         # and 200 USDC
fibx policy set base.allowedRecipients 0xYou…    # and nobody else gets anything
fibx policy show                                 # the rules, and what is used of the daily ones
fibx policy clear base.dailyToken.USDC           # remove one; without a rule, all of them
```

| Rule                                                     | Limits                                                                                                             |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `<chain>.maxValue`, `<chain>.dailyValue`                 | native coin per transaction, and per rolling 24 hours                                                              |
| `<chain>.maxToken.<token>`, `<chain>.dailyToken.<token>` | one token, per transaction (approvals included) and per rolling 24 hours                                           |
| `<chain>.allowedRecipients`                              | who may end up with your coins and tokens; swaps and Aave have to pay you back                                     |
| `<chain>.allowedDestinations`                            | the address a transaction is sent to. For a token that is its contract, so this does **not** limit who receives it |
| `<chain>.maxFee`                                         | network fee per transaction (default: 0.005 ETH, 0.2 HYPE, 50 MON). Over WalletConnect your wallet sets the fee    |
| `maxSlippage`, `allowedChains`                           | slippage a swap may be signed with; chains to sign on                                                              |
| `expiry <YYYY-MM-DD>`                                    | from the start of that day, UTC, **nothing** is signed until you extend or clear it                                |

A refusal says which limit it was. A policy file that cannot be read refuses everything. What counts towards 24 hours is what was signed, also if the network then turned it down; wrapping the native coin counts too, and network fees do not.

A few things are refused with or without a policy: a transaction FibX cannot read, approving any contract but the Fibrous router and the Aave pool, a swap or an Aave action for someone else's wallet, and a fee over the limit above. The last one needs FibX to set the fee, so it covers the other two paths and not WalletConnect, where your wallet sets it and shows it to you.

**What it does not do.** The policy bounds what FibX signs. It is a file on your machine, so it is worth nothing against a program that can edit it, and an agent with a shell can run `fibx policy clear --yes` like you can. Over MCP it cannot: there, loosening the policy, choosing an RPC endpoint and deleting an imported key are put to you in a dialog of your client, or refused if it has none.

## Commands

| Command                                                           | What it does                                                      |
| ----------------------------------------------------------------- | ----------------------------------------------------------------- |
| `quote <amount> <from> <to>`                                      | price, minimum received and price impact of a swap                |
| `trade <amount> <from> <to>` (or `swap`)                          | swap, approval included; wraps and unwraps the native coin at 1:1 |
| `send <amount> <address> [token]`                                 | send the native coin or a token                                   |
| `aave status`, `markets`, `supply`, `borrow`, `repay`, `withdraw` | Aave V3 on Base                                                   |
| `balance`, `portfolio`                                            | one chain, or all of them in USD with Aave                        |
| `tokens [query]`                                                  | the tokens a chain supports                                       |
| `tx-status <hash>`                                                | outcome of a transaction, waiting if it is pending                |
| `history`                                                         | what FibX signed on this machine, from the CLI and from agents    |
| `approvals`, `revoke <token>`                                     | what Fibrous and Aave may still take, and taking it back          |
| `auth …`, `address`, `wallets`, `status`                          | the wallet in use                                                 |
| `policy …`, `config …`, `doctor`, `completion`                    | limits, RPC endpoints, a health check, shell completion           |
| `mcp-start [--read-only]`                                         | the MCP server                                                    |

`--chain base|hyperevm|monad` picks the chain (default `base`), `--json` prints one JSON document on stdout, `--help` on any command lists its flags. Tokens are named by symbol or address and have to be on Fibrous's list for the chain. Amounts are whole tokens with a dot: `1.5`. `1,5` and `$100` are refused.

### Exit codes

| Code         | Meaning                                                                                                              |
| ------------ | -------------------------------------------------------------------------------------------------------------------- |
| `0`          | done                                                                                                                 |
| `1`          | failed. With `--json`, stdout has `{ "error": true, "code", "message", "details"? }`; `doctor --json` has its checks |
| `2`          | the command line is wrong: an unknown command or option, a missing argument, a malformed value                       |
| `3`          | **outcome unknown**: the transaction was sent and may still land. Look it up before sending it again                 |
| `130`, `143` | interrupted                                                                                                          |

A transaction's hash goes to stderr the moment it is sent, before FibX waits for the block (up to 3 minutes), so a run that is killed leaves it behind. `fibx history` has it too.

### Swaps

```bash
fibx trade 100 USDC WETH --slippage 1
fibx trade 0.1 ETH USDC --min-received 199.5     # what `fibx quote` printed
```

Before anything is signed, FibX checks that the route is the swap you asked for: the pinned Fibrous router, your tokens and amount, paid to your wallet, with a minimum no lower than the quote less the slippage (default 0.5%, `--slippage` takes 0.01 to 50). `--min-received` holds the swap to a price you saw earlier. A swap of more than a dollar that would lose over 15% of its value to thin liquidity, or whose cost cannot be told because a price is missing, is refused until you raise `--max-price-impact`.

The router is approved for exactly the amount of the swap, and only once your balance, your policy and the price allow the swap itself. `--approve-max` gives it an unlimited allowance instead. If the swap then fails, the error names the approval that is left.

### Aave

```bash
fibx aave markets                  # rates, caps, what can be borrowed
fibx aave supply 1 ETH
fibx aave borrow 500 USDC
fibx aave repay max USDC
fibx aave withdraw max ETH
```

Base only. Supplying or repaying ETH uses the WETH you hold first and wraps the rest; borrowing ETH gives you WETH; withdrawing ETH unwraps what was withdrawn. All the transactions of an action are run together on the current block before the first one is signed, or, on an endpoint of your own that cannot do that, checked one by one. A borrow or withdrawal that would leave the health factor under 1.1 is refused unless you pass `--accept-risk`.

### RPC endpoints

FibX moves between several public endpoints per chain when one fails. `fibx config set-rpc base https://…` uses yours instead, and only yours. It has to be HTTPS (or localhost) and serve the right chain. `config list`, `get-rpc` and `reset-rpc` do what they say.

## For AI agents

```json
{
	"mcpServers": {
		"fibx": { "command": "npx", "args": ["-y", "fibx", "mcp-start"] }
	}
}
```

22 tools, documented in [MCP.md](https://github.com/Fibrous-Finance/fibx/blob/main/MCP.md): the app (`open_fibx`), quotes, swaps, transfers, Aave, portfolio, history, approvals and the policy. Add `"--read-only"` to the arguments to offer only the ones that change nothing.

For agents that work in a shell, [fibx-skills](https://github.com/Fibrous-Finance/fibx-skills) has the same as skills.

## Security

Found something? [SECURITY.md](https://github.com/Fibrous-Finance/fibx/blob/main/SECURITY.md) says how to report it privately.

What FibX checks itself, whoever asks for the transaction:

- **It signs only what it built.** FibX sets the chain, the recipient, the amount and the calldata itself, whatever an endpoint answers. A route from the API is compared with the request, and what comes back from Privy has to be the transaction that was sent there, byte for byte.
- **It does not take a list's word for a token.** The token's own contract has to agree on the symbol and the decimals.
- **It does not take an RPC's word for a fee**, and refuses one over the limit.
- **It simulates first**, at the fee it signs. A transaction that would revert is not sent.
- **It never calls a sent transaction failed.** If the outcome is unknown, it says so and gives the hash.

What it trusts: the Fibrous API for routes and prices, the RPC endpoints for balances, receipts and Aave's markets, Privy and fibx-server on that path, and your machine.

Files, all readable only by you, are in `~/Library/Preferences/fibx-nodejs` on macOS, `~/.config/fibx-nodejs` on Linux and `%APPDATA%\fibx-nodejs\Config` on Windows: `session.json` (the session, with an imported key encrypted), `encryption-key`, `policy.json`, `config.json`, `walletconnect.json` and `activity.jsonl` (what was signed).

Hosts it talks to: `api.fibrous.finance` and `graph.fibrous.finance`, the RPC endpoints, the WalletConnect relay on that path, fibx-server on Privy's, and `registry.npmjs.org` from `fibx doctor`. No telemetry.

## Development

```bash
pnpm install
pnpm test && pnpm typecheck && pnpm lint
pnpm build            # the widget, then dist/index.js
pnpm dev:ui           # the app in a local host, against fixtures
```

[CONTRIBUTING.md](https://github.com/Fibrous-Finance/fibx/blob/main/CONTRIBUTING.md) has the rest, the release steps included.

| Repository                                                                | Role                                                          |
| ------------------------------------------------------------------------- | ------------------------------------------------------------- |
| **fibx**                                                                  | this one: the CLI, the MCP server and the app                 |
| [fibx-server](https://github.com/Fibrous-Finance/fibx-server)             | stands between FibX and Privy, and holds that wallet's policy |
| [fibx-skills](https://github.com/Fibrous-Finance/fibx-skills)             | skills for agents that work in a shell                        |
| [fibx-telegram-bot](https://github.com/Fibrous-Finance/fibx-telegram-bot) | a Telegram bot on top of the MCP server                       |

## License

[MIT](https://opensource.org/license/MIT). The published bundle includes other packages under their own licences, listed in `dist/THIRD_PARTY_LICENSES.txt`. Among them is the WalletConnect SDK, Portions © 2025 Reown, Inc. All Rights Reserved, under the [WalletConnect Community License](https://github.com/WalletConnect/walletconnect-monorepo/blob/v2.0/LICENSE.md).
