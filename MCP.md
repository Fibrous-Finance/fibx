# MCP server

`fibx mcp-start` serves FibX to any [Model Context Protocol](https://modelcontextprotocol.io) client over stdio: quotes and swaps through Fibrous, transfers, the portfolio and the signing policy on Base, HyperEVM and Monad, and Aave V3 on Base.

## Setup

Most clients take this configuration:

```json
{
	"mcpServers": {
		"fibx": {
			"command": "npx",
			"args": ["-y", "fibx", "mcp-start"]
		}
	}
}
```

| Client         | Where                                                                                  |
| -------------- | -------------------------------------------------------------------------------------- |
| Claude Desktop | `claude_desktop_config.json` (Settings → Developer). Quit the app fully after a change |
| Claude Code    | `claude mcp add fibx -- npx -y fibx mcp-start`                                         |
| Cursor         | `.cursor/mcp.json` in the project, or `~/.cursor/mcp.json`                             |
| VS Code        | `.mcp.json` in the project, or `~/.copilot/mcp-config.json`                            |
| Antigravity    | `~/.gemini/config/mcp_config.json`                                                     |

Quotes, token lists, transaction status and Aave markets work at once. For the rest, choose how FibX signs by running `npx fibx auth setup` in a terminal, or let the model start a WalletConnect pairing with `connect_wallet`. The CLI and the server share one session, one policy and one history.

**Read-only.** Add `"--read-only"` to `args` and the server offers only the tools that change nothing.

## The app

Hosts that render [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview), such as Claude Desktop, draw `open_fibx` as an app: the wallet, its balances, the signing policy and a swap form with the route, filled in from the conversation. The model opens it and the user presses the buttons. Everywhere else the same call returns its JSON.

The app is one document (`ui://fibx/app.html`) that loads nothing from anywhere. It asks the host for one permission, writing to the clipboard, to copy a pairing link.

## What keeps the money safe

- **The policy is the user's.** Every transaction goes through [the local signing policy](README.md#signing-policy), whichever tool asked for it. A model can tighten it. Loosening it, choosing an RPC endpoint and deleting an imported key are put to the user in the client's own dialog ([elicitation](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation)). A client without one gets `CONFIRMATION_REQUIRED` and the command to run.
- **The price the user saw is the price that binds.** `quote.minReceived` goes back into `swap_tokens` as `min_received`, and the swap never signs less.
- **A bad price needs a yes.** Past 15% price impact, or without a price to judge by, `swap_tokens` fails with `PRICE_IMPACT` until `max_price_impact` says otherwise. Less than a dollar's worth goes through at any price.
- **The wallet the user saw is the wallet that pays.** With its address as `wallet`, `swap_tokens` fails with `WALLET_ERROR` if another one signs by now.
- **A call whose answer got lost is not paid twice.** One that is cancelled signs nothing more. The next identical call waits until it is known what became of the first, returns that, and sends nothing; its first text block says so, and the JSON is in the last one. Not every client says when it stops waiting, so this also goes for an identical call within ten minutes of one that took over 4 seconds. Whoever wants it twice calls once more. While a call is running that nobody cancelled, an identical one is refused with `TX_UNCONFIRMED`.
- **Every tool that changes something says so** (`readOnlyHint: false`, `destructiveHint: true`), for clients that ask before running one. Keep that on.

The app's buttons use tools of their own (`app_set_policy_rule`, `app_clear_policy_rule`, `app_connect_wallet`, `app_logout`), because pressing one already is the user's decision. It covers what the app showed and no more: a press that would delete a key imported since is refused. They exist only for a host that declares MCP Apps, and are marked `visibility: ["app"]`, which tells it to keep them from the model.

What this cannot do: an agent that also has a shell can edit the policy file or run `fibx policy clear --yes`. For one of those, sign with your own wallet over WalletConnect, or keep little in the one it uses.

## Tools

Inputs marked `?` are optional. `chain` is `base`, `hyperevm` or `monad`, `base` when left out. Tokens are named by symbol or address. Amounts are whole tokens as a decimal string: `"1.5"`. `"1,5"` and `"$100"` are refused.

| Tool                 | What it does                                                      | Session | Changes something |
| -------------------- | ----------------------------------------------------------------- | ------- | ----------------- |
| `open_fibx`          | the session, balances, policy and a quote in one call, as the app | no      | no                |
| `list_tokens`        | the tokens a chain supports                                       | no      | no                |
| `get_quote`          | price, minimum received, price impact and route of a swap         | no      | no                |
| `swap_tokens`        | swaps, approval included                                          | yes     | **yes**           |
| `send_tokens`        | sends the native coin or a token                                  | yes     | **yes**           |
| `get_tx_status`      | confirmed, reverted, pending or not found                         | no      | no                |
| `get_balance`        | holdings on one chain                                             | yes     | no                |
| `get_portfolio`      | holdings on every chain and in Aave, in USD                       | yes     | no                |
| `get_activity`       | what FibX signed on this machine                                  | no      | no                |
| `get_approvals`      | what Fibrous and Aave may still take                              | yes     | no                |
| `revoke_approval`    | takes an approval back                                            | yes     | **yes**           |
| `get_aave_markets`   | rates, caps and limits on Base                                    | no      | no                |
| `get_aave_status`    | supplies, borrows and health factor                               | yes     | no                |
| `aave_action`        | supplies, borrows, repays or withdraws                            | yes     | **yes**           |
| `get_policy`         | the limits on what FibX signs                                     | no      | no                |
| `set_policy_rule`    | sets one limit; a looser one is put to the user                   | no      | **yes**           |
| `clear_policy_rule`  | removes one or all; put to the user                               | no      | **yes**           |
| `get_auth_status`    | which wallet signs, and how                                       | no      | no                |
| `connect_wallet`     | starts a WalletConnect pairing                                    | no      | **yes**           |
| `get_connect_status` | how that pairing stands                                           | no      | no                |
| `logout`             | ends the session                                                  | no      | **yes**           |
| `config_action`      | reads or changes RPC endpoints; a new one is put to the user      | no      | **yes**           |

### open_fibx

```text
Input:  { chain?, from?, to?, amount?, slippage? }
Output: { asOf, chain, native: { symbol, reserve }, auth, balances, policy, terms, quote, quoteError }
```

`auth` is `get_auth_status`, `policy` is `get_policy` and `quote` is `get_quote`. `balances` is null without a session or when they could not be read. `terms` has the pair as the token list spells it, with an empty `amount` if none was given. A quote that failed sets `quoteError: { code, message, details? }` and the call still succeeds. `native.reserve` is what to leave behind for fees when spending all of the native coin.

### list_tokens

```text
Input:  { chain? }
Output: { chain, tokens: [{ symbol, name, address, decimals, price? }] }
```

### get_quote

```text
Input:  { amount, from_token, to_token, chain?, slippage? }
Output: { input, output, rate, slippage, router, chain, quote }
quote:  { fromToken, toToken, inputAmount, outputAmount, minReceived, slippage,
          usdIn, usdOut, priceImpact, route: [{ protocol, displayName?, pool }], routerAddress, chain }
```

`priceImpact` is the percentage of value lost, from spot prices. It and the USD values are null when a price is missing: unknown, not zero. A wrap or unwrap is 1:1 and returns `{ input, output, rate, operation, chain }`.

### swap_tokens

```text
Input:   { amount, from_token, to_token, chain?, slippage?, min_received?, max_price_impact?, wallet?, simulate? }
Sent:    { txHash, operation, amountIn, amountOut, minReceived, tokenIn, tokenOut, router, chain, explorer? }
Preview: { success, mode, operation, amountIn, amountOut, minReceived, tokenIn, tokenOut, router, chain,
           requiresApproval, priceImpact, simulated?, estimatedGas?, estimatedFee? }
```

`slippage` is a percentage from 0.01 to 50, 0.5 by default. `min_received` is a floor in units of `to_token`. The route is checked against the request before anything is signed; one that does not match is refused with `ROUTE_REJECTED`. The hash comes back once the swap is sent, so ask `get_tx_status` how it went.

An approval, if one is needed, is sent only after the balance, the policy and the price allow the swap, and is waited for. An error then has `details.approval: { txHash?, status }`: `confirmed` when only the swap failed, and `unknown`, `reverted` or `replaced` when the approval itself did, with the swap not signed.

`estimatedGas` is in gas units and `estimatedFee` in the native coin (`"0.000004 ETH"`). When the swap needs an approval first and no endpoint can run the two together, as on Monad's public ones, both are missing and `simulated` is `"approval only"`: the balance, the price and the policy were checked, and the swap itself was not run.

### send_tokens

```text
Input:   { amount, recipient, token?, chain?, simulate? }
Sent:    { txHash, amount, token, recipient, chain, explorer? }
Preview: { success, mode, amount, token, recipient, chain, estimatedGas?, estimatedFee? }
```

Without `token`, the native coin. `recipient` is a full address: names are not resolved, and one whose checksum does not match is refused, as are the zero address, the token's own contract and the Fibrous router.

### get_tx_status

```text
Input:  { hash, chain? }
Output: { hash, status, chain, blockNumber?, gasUsed?, from?, to?, explorer? }
```

`status` is `confirmed`, `reverted`, `pending` or `not_found`, and none of them is an error. A transaction that FibX signed in the last two minutes is `pending` until it is in a block, also where the nodes do not show it yet.

### get_balance, get_portfolio

```text
get_balance   { chain? }  →  { wallet, chain, native: { symbol, reserve }, balances: { "ETH": "0.5", … } }
get_portfolio { }         →  { wallet, totalUsd, incomplete?,
                               chains: [{ chain, totalUsd, assets: [{ symbol, balance, price, usdValue }] }],
                               defi: [{ protocol, chain, suppliedUsd, collateralUsd, debtUsd, netUsd, healthFactor, supplies, borrows }] }
```

`balances` is by symbol. A token that shares its symbol with another, or with the native coin, is under its address.

In the portfolio, `price` and `usdValue` are null for a token nobody has a price for. `incomplete: [{ source, reason }]` names a chain, or Aave, that could not be read or has such tokens; the total is too low then.

### get_activity

```text
Input:  { limit?, chain? }
Output: { count, transactions: [{ at, chain, action, amount?, token?, recipient?, txHash?, explorer? }] }
```

Every transaction signed on this machine, newest first, by the CLI and by any agent. It records signatures, not outcomes. An entry without a hash was handed over for signing, and no answer is known: it may still be waiting in the user's wallet.

### get_approvals, revoke_approval

```text
get_approvals   { chain? }                              →  { wallet, chain, approvals: [{ token, amount, spender, spenderAddress }], unread? }
revoke_approval { token, spender?, chain?, simulate? }  →  { success, token, chain, revoked: [{ spender, spenderAddress, allowance, txHash?, explorer? }],
                                                             message?, mode?, estimatedGas?, estimatedFee? }
```

Covers the contracts FibX approves, the Fibrous router and the Aave pool, for listed tokens. `spender` revokes any other contract you name. With nothing to revoke, `message` says so.

### Aave V3

```text
get_aave_markets { }  →  { chain, marketCount, markets: [{ symbol, address, supplyAPY, borrowAPY, borrowingEnabled, isFrozen, isPaused,
                           totalSupply, totalBorrow, availableLiquidity, supplyCap, borrowCap, ltv, liquidationThreshold }] }
get_aave_status  { }  →  { wallet, chain, healthFactor, suppliedUSD, totalCollateralUSD, totalDebtUSD, netUSD, availableBorrowsUSD,
                           ltv, liquidationThreshold, supplies: [{ symbol, amount, usd, usedAsCollateral }], borrows: [{ symbol, amount, usd }] }
aave_action      { action, amount, token, chain?, accept_risk?, simulate? }
            Sent:     { status, txHash, action, amount, token, chain, healthFactorBefore, healthFactorAfter,
                        steps: [{ step, hash }], wrapped?, unwrapped?, warning?, note?, explorer? }
            Preview:  { success, mode, action, amount, token, chain, healthFactorBefore, healthFactorAfter,
                        steps: [{ step }], wrapped?, unwrapped?, warning?, estimatedGas?, estimatedFee? }
```

`action` is `supply`, `borrow`, `repay` or `withdraw`; `amount` may be `"max"` for the last two. `chain` can only be `base`. All of an action's transactions are run together on the current block before the first one is signed, and a preview returns what that showed. `aave_action` waits for each to confirm. If a later one fails, `details.completed` lists the ones that already went through.

A borrow or withdrawal that would leave the health factor under 1.1 fails with `HEALTH_FACTOR` unless `accept_risk` is true. `healthFactor` is null without debt.

### Policy

```text
get_policy        { }                         →  { state, path, rules?, lines?: [{ rule, values, used? }], message? }
set_policy_rule   { rule, value }             →  { ok, rule, value, rules, lines }
clear_policy_rule { rule } or { all: true }   →  { ok, changed, rule?, rules?, lines?, message? }
```

`state` is `active`, `absent` (nothing is limited) or `unreadable` (the file is damaged, and nothing is signed). The rules are listed [in the README](README.md#signing-policy). `used` is what the last 24 hours took of a daily one.

### Session and endpoints

```text
get_auth_status    { chain? }                →  { authenticated, sessionExpired, walletAddress, sessionType, authType,
                                                 requiresApprovalPerTransaction, chain, fibrousStatus }
connect_wallet     { }                       →  { uri, pairingId } and the QR code as an image
get_connect_status { pairingId }             →  { status: "pending" | "connected" | "failed" | "unknown", address?, error? }
logout             { }                       →  { ok, message }
config_action      { action, chain?, url? }  →  { action, chain?, url?, custom?, rpcUrls? }
```

`connect_wallet` returns at once; poll `get_connect_status` while the user scans. The pairing replaces the session once their wallet accepts. RPC URLs are shown up to their host, because the rest is often an API key.

## Errors

A failed call is a tool result with `isError: true` and this body:

```json
{
	"success": false,
	"error": "The price moved: this swap now gives 98 DAI, below the 99.5 agreed to. Get a new quote.",
	"code": "PRICE_MOVED",
	"details": { "amountOut": "98", "minReceived": "99.5" }
}
```

`rawMessage` is added when the error came from the chain or a library. Some calls take more than one transaction. When a later one fails, `details` has the ones that went out: `approval` for a swap, `completed` for `aave_action`, `sent` for `revoke_approval`. The codes worth handling:

| Code                                                                         | Meaning                                                                                           |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `TX_UNCONFIRMED`                                                             | **Sent, outcome unknown.** `details.txHash` when there is one. Look it up; do not repeat the call |
| `TX_REVERTED`, `TX_REPLACED`                                                 | It landed and failed, or the user replaced it from the wallet                                     |
| `POLICY_BLOCKED`                                                             | The user's own limit. `details.rule` names it                                                     |
| `CONFIRMATION_REQUIRED`                                                      | The user declined, or has to do this in a terminal: `details.command`                             |
| `PRICE_MOVED`, `PRICE_IMPACT`                                                | Quote again; or the price is bad and needs the user's agreement                                   |
| `HEALTH_FACTOR`                                                              | It would leave the Aave position close to liquidation                                             |
| `INSUFFICIENT_FUNDS`, `SIMULATION_FAILED`                                    | It would fail on chain, so it was not sent                                                        |
| `WALLET_ERROR`                                                               | The wallet cannot sign this, or is not the one in `wallet`                                        |
| `WALLET_REJECTED`                                                            | Declined on the user's phone                                                                      |
| `CANCELLED`                                                                  | The client gave up before the signature                                                           |
| `NOT_AUTHENTICATED`, `SESSION_EXPIRED`                                       | The user has to sign in                                                                           |
| `TOKEN_NOT_SUPPORTED`, `TOKEN_AMBIGUOUS`, `ROUTE_NOT_FOUND`                  | Not on the list, several of that name, or no way to trade the pair                                |
| `INVALID_AMOUNT`, `INVALID_ADDRESS`, `VALIDATION_ERROR`, `UNSUPPORTED_CHAIN` | The call itself is wrong                                                                          |
| `RPC_ERROR`, `FIBROUS_ERROR`, `PRIVY_ERROR`                                  | A service did not answer, or refused. The transaction that failed was not sent                    |

A call that never reaches the tool has no such body. Arguments that do not fit the schema come back as plain text, and a tool that does not exist, or is off for this client, is a protocol error (`-32602`).

Tools that sign send progress notifications to a client that asks for them, at every step and every 10 seconds while someone is looking for their phone.

## Environment

| Variable              | What for                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `FIBX_SESSION_SECRET` | encrypts an imported key instead of the key file: 64 hex characters, or a passphrase                                     |
| `FIBX_WC_PROJECT_ID`  | your own WalletConnect project ([dashboard.reown.com](https://dashboard.reown.com)), if the shared one runs out of quota |
| `FIBX_API_URL`        | your own [fibx-server](https://github.com/Fibrous-Finance/fibx-server), for a Privy wallet                               |

## When something is wrong

`npx fibx doctor` checks the version, the files, the session, the policy and every endpoint.

| Problem                            | Try                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------ |
| The server does not start          | Node.js 20.17+, 22.13+ or 24+, and `npx -y fibx --version`                           |
| It is an old version               | `npm install -g fibx@latest`, then restart the client: `npx` prefers a global fibx   |
| The app does not appear, or is old | The host does not render MCP Apps; or quit it fully, since the server starts with it |
| Rate limits                        | `npx fibx config set-rpc <chain> <url>` in a terminal, with an endpoint of your own  |
| A pairing never connects           | The chain has to be in the wallet already. Check `FIBX_WC_PROJECT_ID` if you set one |
