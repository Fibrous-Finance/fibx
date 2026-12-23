# Changelog

All notable changes to FibX. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[SemVer](https://semver.org/) while below 1.0, where a minor bump may change a
contract.

## [Unreleased]

## [0.11.2] — 2026-12-23

### Fixed

- Over WalletConnect, a swap could run out of gas on the chain: it then changes
  nothing and still costs its fee. FibX left the gas limit to the wallet, and not every
  wallet leaves room over its own estimate. MetaMask leaves none on a network that you
  added yourself. FibX now sends its limit along, and the wallet can still change it.
- Whichever way FibX signs, a transaction gets 50% of room over the estimate on Base and
  30% on HyperEVM, instead of 20%. A swap through several pools can need more by the time
  it is in a block. Gas that is not used costs nothing there, but a `maxFee` rule is held
  against the whole limit.
- On HyperEVM, many quotes and swaps ended with `ROUTE_REJECTED`. Fibrous names the output
  twice in a route, sometimes with a little more for the router than in the quote, and
  FibX wanted both to be equal. It now refuses only a route that names less than the quote.
- On HyperEVM, the room over the estimate no longer makes a large swap too big for a block
  that it fits in.

## [0.11.1] — 2026-12-23

### Changed

- The MCP server runs on version 2 of the MCP SDK; version 1 gets no fixes after
  January 2027. Clients connect as before. A tool that does not exist, or is off for
  the client, is now a protocol error (`-32602`) and no longer a result with
  `isError`.
- WalletConnect, Preact and the MCP Apps SDK are current again.

### Fixed

- Without a policy, FibX said that nothing limits what it signs. What nothing limits
  is how much it sends, and to whom: some transactions are refused with or without
  one, as the README lists.
- MCP.md named files that VS Code and Antigravity no longer use for MCP servers.
- The README said that every impossible value ends with exit code 2. A malformed one
  does. One that has to be looked up first, such as too many decimals for a token,
  ends with 1.

## [0.11.0] — 2026-12-23

**Upgrade from any earlier version.** In 0.10.2 and before, the RPC endpoint could
decide which chain a transaction was signed for; see Security.

### Upgrading

- Run `npm install -g fibx@latest`, then restart every MCP client that uses FibX: a
  server keeps running the version it started with. A client that starts `npx fibx`
  gets the new version by itself only where FibX is not installed globally.
- **Do not leave an older version running beside this one.** It cannot read a policy
  that has one of the new rules. It then signs nothing, but still lets an agent delete
  that policy. What it sends is not in `fibx history`, does not count towards a daily
  limit, and can take the nonce of a transaction that this version is sending.
- **Going back to 0.10.2 has two limits.** It refuses to sign under a policy with a new
  rule. And a key imported under a passphrase in `FIBX_SESSION_SECRET` is saved anew at
  its first transaction, in a form that 0.10.2 cannot read: it then asks you to log in,
  and logging in deletes the key. Keep a copy of the key.

### Security

- **An RPC endpoint can no longer change what is signed.** Transactions were
  filled in by the endpoint before signing, chain id included, so a hostile one
  could have a transaction for Monad signed for Base. FibX now sets every field
  itself, on all three signing paths.
- **Network fees have a ceiling**: 0.005 ETH, 0.2 HYPE or 50 MON per transaction,
  or your own `<chain>.maxFee`. The fee is the endpoint's word, and no limit
  covered it. Over WalletConnect your wallet sets the fee, and this does not apply.
- **FibX only approves the Fibrous router and the Aave pool**, both pinned, only
  signs swaps and Aave actions for the wallet itself, and signs nothing it cannot
  read, with or without a policy. The pool's address used to be asked of the RPC
  endpoint.
- **FibX no longer signs whatever the route API returns.** The router must be the
  Fibrous router, and the swap must sell the requested token and amount, buy the
  requested token, pay your wallet, and set a minimum no lower than the quote less
  the slippage. Anything else is `ROUTE_REJECTED`.
- **A token is checked against its own contract** before it is sent, swapped or
  capped. The list of tokens alone decided what "1 USDC" was: with the wrong number
  of decimals in it, that was 100 USDC. An Aave market is refused when the RPC
  endpoint gives it another name, address or decimals than FibX knows it by.
- **An agent can no longer lift the policy that bounds it.** Over MCP, loosening a
  rule, choosing an RPC endpoint and deleting an imported key are put to the user
  in the client's own dialog, or refused with `CONFIRMATION_REQUIRED` where the
  client has none. The dialog shows the rules as they are and as they would be.
  Tightening still works at once.
- A policy file that says two things about one token, or limits the native coin as
  a token, refuses everything. Impossible dates are refused as an expiry.
- What comes back from fibx-server has to be the transaction that was sent to be
  signed, byte for byte.
- `config set-rpc` takes HTTPS only (or localhost), and only an endpoint that
  serves that chain. One that an older version saved stays in use, and `fibx doctor`
  names it. Tool results and errors show RPC URLs up to the host: the rest is often
  an API key.
- A passphrase in `FIBX_SESSION_SECRET` is stretched with scrypt and a salt. It
  was hashed once. An imported key saved the old way is saved anew when it next
  signs.
- Names, messages and errors from outside lose their control and bidirectional
  characters before they reach a terminal or a model.
- `session.json` and `config.json`, which older versions left readable to every user
  of the machine, are closed when FibX reads them. Logging out removes a session
  that `session.json` is only a link to.
- Dependencies with known vulnerabilities are updated (123 advisories to 1, of low
  severity). Every one of them was a build tool or part of the bundle.
- Releases are published from GitHub Actions with npm provenance, and carry an
  SBOM of the packages inside the bundle. `SECURITY.md` says how to report a
  problem privately.

### Added

- **Limits that see the money.** `fibx policy set` takes `<chain>.dailyValue` and
  `<chain>.dailyToken.<token>` for a rolling 24 hours, `<chain>.maxToken.<token>`
  per transaction, `<chain>.allowedRecipients`, `<chain>.maxFee` and
  `maxSlippage`. They read the calldata, so a token transfer's amount and
  recipient count, and so does wrapping the native coin. `policy show` prints what
  is used of the daily ones.
- **A swap can be held to the price you saw**: `trade --min-received`, and
  `min_received` in `swap_tokens`. `quote` prints the command with it. `swap_tokens`
  also takes the `wallet` that is expected to pay, and refuses if another one signs.
- **A bad price is refused.** A swap that loses more than 15% of its value to thin
  liquidity, or whose cost cannot be told, needs `--max-price-impact`
  (`max_price_impact`).
- `fibx history` (`get_activity`): what FibX signed on this machine from this
  release on, by the CLI and by agents.
- `fibx approvals` and `fibx revoke` (`get_approvals`, `revoke_approval`).
- `fibx tokens`, `fibx doctor`, `fibx completion bash|zsh|fish`, and `fibx swap` as
  another name for `trade`.
- `fibx mcp-start --read-only` offers only the tools that change nothing.
- `fibx auth import --stdin`, and keys without `0x` in front.
- **Several RPC endpoints per chain.** When one fails or throttles, the next one
  answers. A custom one replaces them all.
- **Aave is checked before the first signature**: balance, caps, gas, the policy
  and the health factor, for every step of the action. One that would leave the
  health factor under 1.1 takes `--accept-risk` (`accept_risk`); under 1.5 it
  warns. `aave … --simulate` runs the steps on the current block and shows the fee
  and the health factor before and after.
- The FibX app shows and edits every kind of policy rule, with what each one
  limits and what the last 24 hours used. It shows the network fee after a
  simulation, and asks for a price impact of 5% or more, or an unknown one, to be
  accepted by name.
- MCP progress notifications while a transaction is signed and confirmed.

### Changed

- **Exit codes**: 2 for a wrong command line (an unknown command or option, a
  missing argument, a value that cannot be right), 3 when a transaction was sent and its
  outcome is unknown, 130 and 143 when interrupted (it was 0), 1 for every other
  failure.
- **A failed tool call has `isError: true`**, with the same JSON body as before.
  `rawMessage` is there only when the chain or a library said it.
- **`fibx send` and `fibx trade` wait for the receipt** (up to 180 seconds) before
  printing "confirmed", and fail when the transaction reverts. The hash goes to
  stderr as soon as the transaction is sent, so a run that is killed leaves it
  behind. `swap_tokens` and `send_tokens` still return the hash at once.
- **An amount with a comma or a `$` is refused** on every command and tool. Both
  were stripped, so `1,5` traded 15 and `$100 ETH` traded 100 ETH. `--slippage 1,5`
  is refused too; it was read as 1. More decimal places than the token has are
  refused rather than rounded.
- **`--json` is JSON everywhere**, wrong arguments, `policy`, `config` and
  `auth logout` included: one document on stdout, `{ "error": true, "code",
"message", "details"? }` for a failure, status lines on stderr.
- In a preview, `estimatedGas` is gas units and `estimatedFee` the cost in the
  native coin, in the CLI as in the tools. The CLI used to print the cost as
  `estimatedGas`.
- `get_tx_status` reports `pending` and `not_found` instead of failing.
- Failures have codes of their own: `PRICE_MOVED`, `PRICE_IMPACT`,
  `INSUFFICIENT_FUNDS`, `SIMULATION_FAILED`, `CANCELLED`, `TX_REPLACED`,
  `TX_NOT_FOUND`, `HEALTH_FACTOR` and `TOKEN_AMBIGUOUS`, where there was
  `UNKNOWN_ERROR` or nothing at all, and `WALLET_REJECTED`, which was
  `WALLET_ERROR`.
- `get_auth_status` and `fibx status` say when a session has expired
  (`sessionExpired`) instead of calling it authenticated: a Privy login after seven
  days, a WalletConnect pairing when the wallet has ended it.
- `connect_wallet` returns the QR code as an image rather than as text.
- Replacing or ending a session that holds an imported key asks first; `--yes`
  answers for a script.
- A mistyped address is caught by its checksum, and FibX refuses to send to the
  zero address, a token's own contract or the router. `send` refuses an empty
  token, which an unset shell variable leaves behind: it sent the native coin.
- **Connecting another wallet keeps the current session until the new wallet
  approves.** It was ended first, so a declined pairing signed you out. Wallets are
  asked for permission to send transactions, and no longer for signatures of
  messages, which FibX never used.
- `aave status` lists every supply and borrow, `aave markets` has compounded APYs,
  caps, liquidity and frozen or paused markets, and both fail rather than print an
  empty list. `--chain` other than Base is refused; it was ignored.
- `portfolio` uses current prices, prints "no price" where it printed `$0`, counts
  Aave supplies that are not collateral, and says what a partial total leaves out.
- In the FibX app a swap cannot settle below the minimum on the card, and quotes
  refresh every 30 seconds. Slippage above 5% is refused there, and the balance
  button leaves enough of the native coin for the network fee.
- A damaged `session.json` or `config.json` is an error that names the file. The
  first read as "not signed in" and the next login overwrote it, imported key
  and all; the second went back to the public RPC endpoints.
- **Node.js 20.17+, 22.13+ or 24+**, which is what the bundled dependencies need.
  `engines` said `>=18`.
- The bundle is 27% smaller, and the app's document 13%.

### Removed

- **Citrea.** It had not been offered since 0.9.0.

### Fixed

- **Sending a token works** with an imported key and with a Privy wallet. FibX
  asked the public RPC endpoint to sign the transfer, which no public endpoint
  does.
- **A transaction is simulated at the fee it is signed with.** Some pools turn down a
  high priority fee. FibX did not name one when it simulated, so a swap could pass and
  then revert on the chain.
- **A lost reply is no longer a failed transaction.** If the network does not
  confirm receiving a transaction, FibX looks for it, and otherwise reports
  `TX_UNCONFIRMED` with its hash. It used to say "RPC server error — please retry",
  and retrying pays twice.
- **Ctrl-C works while FibX is busy.** With the spinner turning it did nothing, and
  the transaction went out. In a terminal that reports no width, the spinner itself
  never ended.
- **Two transactions at once no longer take the same nonce**, not even from the CLI
  and an MCP server side by side. One of them was dropped after its hash had been
  reported.
- **Cancelling a tool call stops it before the next signature**, and the same call
  again does not send again: it waits for what became of the first. A call that took
  over 4 seconds is treated the same for ten minutes, because not every client says
  when it stops waiting.
- A transaction cancelled or replaced from the wallet is reported as such. It was
  reported as confirmed.
- Errors are told apart by their type. FibX looked for digits like 429 and 503
  anywhere in the message, calldata included, and took those for a busy server.
- **The encryption key file is never replaced.** When it did not hold a valid key,
  FibX silently wrote a new one over it, and every imported key became
  undecryptable. One that cannot be decrypted now fails with
  `DECRYPTION_FAILED` and deletes nothing.
- Files in the config directory are replaced in one step, so a full disk or a
  crash cannot leave half a session behind.
- A reverted approval stops the swap at once. A swap after an approval gets a
  fresh route, and still has to meet the first one's minimum. If it fails, the
  error names the approval that is left, and none is sent for a swap that your
  balance, your policy or the price rules out.
- **The FibX app no longer offers the same swap again after a slow or lost
  approval.** It says that the outcome is unknown, looks it up, and stays locked
  until there is one. A conversation that is opened again shows what was sent since.
- **The FibX app only acts on what it shows.** If the wallet was changed elsewhere, a
  swap is refused instead of being paid from the new one, and ending the session no
  longer deletes a private key that was imported in the meantime. Holding Enter no
  longer runs from Simulate into Swap.
- **An error from a wallet is not a no.** It may have sent the transaction first, so
  FibX reports `TX_UNCONFIRMED` unless the wallet clearly declined. When the
  WalletConnect relay cannot be reached, it says that nothing was asked.
- A pairing made with `fibx auth connect` is no longer broken by an MCP server that
  runs beside it.
- `tx-status` follows a transaction that was sped up from the wallet, and asks every
  endpoint before it says that one was never sent. A cancelled one is `TX_REPLACED`.
- FibX goes on when the host of the token list does not answer: with the last list it
  had, after one short wait.
- `aave withdraw max ETH` unwraps what Aave paid out, and not the WETH you already
  held. `aave repay max` no longer fails for want of an interest buffer. An action
  that fails halfway lists the transactions that went through.
- Every Aave market on Base works, GHO and EURC included, and a token Aave does not
  list is refused before anything is approved.
- A key imported while a WalletConnect pairing was open is no longer deleted when
  that pairing is approved.
- `auth import` never shows the key, neither with a key press nor in an error.
- `balance` gives tokens that share a symbol their addresses. One hid the other,
  and one named after the native coin replaced its balance.
- The FibX app keeps what you typed while you pick a token, pair a wallet or change
  the chain, loads fresh data in a re-opened conversation, and works with a
  keyboard and a screen reader. Its text has the contrast WCAG AA asks for.
- Commands end when they are done, also when a WalletConnect relay does not answer.
- `NO_COLOR` and `--no-color` turn off every color, and links are no longer printed
  into pipes.

## [0.10.2] — 2026-11-06

### Changed

- The app's header, while it opens and on failure too, shows FibX by
  Fibrous, the brand kit's endorsed lockup, in place of the Fibrous symbol
  and the word FibX. It is 20 px tall, the kit's minimum, in the kit's duo
  colours for the theme: the symbol Signal #22E6EE and the words white on
  dark, #007E85 and navy #272D3E on light. Brand teal was 2.4:1 on the light
  ground, below the kit's 3:1 floor for the symbol.
- The app takes its light or dark theme from the host — the chat app it is
  drawn in — and follows it when the host changes theme. It used to read only
  the OS setting, once, so a dark chat on a light OS drew the light app and
  the lockup's light colours. The OS setting is now only the fallback for a
  host that sends no theme.

## [0.10.1] — 2026-09-05

### Changed

- The server's instructions and the tool descriptions no longer ask the model
  to guess whether its host renders UI. `open_fibx` is to be called first for
  any wallet, balance, quote or swap question in every host — it returns the
  session, balances, policy and quote in one snapshot, and renders the app
  where the host can. `get_auth_status` no longer says "always call this
  first", which had been pulling the model away from the app; and the model is
  told not to call `get_connect_status` without a `pairingId`.

## [0.10.0] — 2026-09-05

### Added

- **The FibX app as MCP Apps UI.** One tool, `open_fibx`, bound to one
  `ui://fibx/app.html` document: wallet, balances, signing policy and a swap
  form with the Fibrous route, rendered inline in hosts that support MCP Apps
  (Claude Desktop) and pre-filled from the conversation. The user presses
  Simulate and Swap; the model never does. Text-only hosts get the same call's
  JSON snapshot. Built with Preact and Vite, inlined into the single `dist`
  file — still no runtime dependencies.
- `list_tokens` — the tokens Fibrous supports on a chain, with address,
  decimals and USD price.
- **Your own wallet over WalletConnect.** `fibx auth connect` pairs a wallet
  by QR; every transaction is approved on the phone. Over MCP, `connect_wallet`
  and `get_connect_status` do the same, and `logout` ends the pairing.
- **A local signing policy.** `fibx policy show|set|clear` writes a file the
  user owns — `maxValue` per chain, `allowedChains`, `allowedDestinations`,
  `expiry` — enforced before every signature on all three signing paths. Over
  MCP: `get_policy`, `set_policy_rule`, `clear_policy_rule`. A refusal is
  `POLICY_BLOCKED` with the rule named.
- `fibx auth setup` presents the three signing paths as peers instead of
  steering everyone to Privy.
- `get_quote` returns the route Fibrous already computed, with protocol ids
  resolved to names.
- A dev host for the widget (`pnpm dev:ui`), with fixtures for every state
  and a guarded bridge to the real server.

### Changed

- The MCP server's instructions tell the model the app exists and is the entry
  point in a UI-rendering host; `get_auth_status` is no longer demanded before
  every read.
- Failures inside the app are sentences, never an RPC dump: a shortfall is
  refused before any call, an `eth_estimateGas` failure reads "The simulation
  failed", and a broadcast whose receipt never arrives is "Unresolved", not
  confirmed.
- The slippage bound is defined once (0.01–50 %) and shared by the CLI, the
  MCP tools and the app.
- Citrea is withdrawn from the offering (delisted by Fibrous on 2026-08-10);
  the chain rows remain, the lookup refuses it.

### Fixed

- `get_portfolio` no longer fails on the withdrawn chain.
- `balance` no longer lists the native coin twice.
- A cancelled transaction prints one line, not a stack.
- The WalletConnect SDK stays off every command's startup path.
- `set_policy_rule` advertises the right hint; clearing everything requires
  `all: true`; clearing a rule that is not set is a no-op, not an error.
- Every path that replaces a session first ends the WalletConnect pairing it
  is replacing.

### Security

- The dev host's bridge binds 127.0.0.1 only, checks the exact origin, and
  relays an allowlist of tools — it can reach the real wallet, and says so.
- The app never gets a raw key, a session secret or the policy file: it sees
  what `open_fibx` returns and calls the same tools any client can.

## [0.9.0] and earlier

See the [git history](https://github.com/Fibrous-Finance/fibx/commits/main)
and the [npm versions](https://www.npmjs.com/package/fibx?activeTab=versions).

[Unreleased]: https://github.com/Fibrous-Finance/fibx/compare/v0.11.2...HEAD
[0.11.2]: https://github.com/Fibrous-Finance/fibx/compare/v0.11.1...v0.11.2
[0.11.1]: https://github.com/Fibrous-Finance/fibx/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/Fibrous-Finance/fibx/compare/v0.10.2...v0.11.0
[0.10.2]: https://github.com/Fibrous-Finance/fibx/compare/v0.10.1...v0.10.2
[0.10.1]: https://github.com/Fibrous-Finance/fibx/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/Fibrous-Finance/fibx/compare/v0.8.2...v0.10.0
