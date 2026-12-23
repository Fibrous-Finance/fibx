# FibX

A zero-runtime-dependency CLI and stdio MCP server for DeFi on Base, HyperEVM
and Monad — swaps and quotes through Fibrous aggregation, transfers, portfolio,
Aave V3. One published artifact serves both surfaces: `fibx <command>` for
people, `fibx mcp-start` for agents.

## Three signing paths, and why that matters

Every design decision in this repo comes back to this. A user signs through one
of three paths, and they are peers rather than a default plus fallbacks:

| Path                           | Key lives                   | Approval                          | Bounded by                                        |
| ------------------------------ | --------------------------- | --------------------------------- | ------------------------------------------------- |
| WalletConnect (`auth connect`) | the user's own wallet       | every transaction, on their phone | the wallet, plus the local policy                 |
| Privy (`auth login <email>`)   | Privy, server-side          | none — runs unattended            | a server-side Privy policy, plus the local policy |
| Imported key (`auth import`)   | `session.json`, AES-256-GCM | none — runs unattended            | **the local policy alone**                        |

`fibx auth setup` presents the choice. The **local signing policy** — a
user-owned JSON file of limits — is enforced in front of all three, by one
function (`signWithinPolicy`, `src/services/policy/enforce.ts`) that both ways of
signing go through: `services/chain/signer.ts` for the key and Privy paths, and
the WalletConnect provider before the request reaches the relay.

The product argument is that this file is **the user's, on the user's machine**.
Anything that would move it server-side takes the argument with it.

## Hard constraints

- **`dependencies` in `package.json` must stay absent.** Everything ships
  bundled by tsup with `noExternal: [/.*/]`, so `npx fibx` is near-instant. New
  packages go in `devDependencies` only, always.
- **ESM.** Imports carry `.js` extensions even for TypeScript sources. No
  `require()` in source.
- **Style:** tabs for indentation, double quotes, semicolons. Prettier and
  ESLint are the arbiters; run them.
- **Tests are vitest**, colocated as `<name>.test.ts` beside the source.
- **Errors a user can meet are `FibxError` with a code** from `src/lib/errors.ts`,
  and `explainError` (`src/lib/explain-error.ts`) is the one place that puts
  everybody else's into words. The CLI and the MCP tools print the same.
- **`package.json` and `server.json` versions move together.** The MCP registry
  rejects a publish whose manifest version does not match the npm package.
- **Node floor is the bundle's.** `engines.node` is
  `^20.17.0 || ^22.13.0 || >=23.5.0`: the intersection of the `engines` of
  every package tsup bundles, read from `pnpm-lock.yaml` — inquirer 13 and
  mute-stream set it. Raise it, the tsup `target` and the docs together when a
  bundled dependency raises its own. Developing needs more: Vite 8 and rolldown
  want `^20.19.0 || >=22.12.0`.

## Commands

```bash
pnpm test          # typecheck and build the widget, then vitest
pnpm build         # the widget (vite), the bundle (tsup), then scripts/check-bundle.mjs
pnpm dev <command> # the CLI from src/; mcp-start serves the last build:ui
pnpm build:ui      # the widget alone — the dev host serves this build
pnpm dev:ui        # the widget in a local host, against fixtures
pnpm dev:ui:bridge # the same host against the REAL server — a Swap there is a real swap
pnpm typecheck     # tsc --noEmit, for src/ and ui/
pnpm lint          # eslint .
pnpm format:check  # prettier --check .
```

Run the type check before believing a change is done. It has caught phantom
dependencies on this repo that vitest passed straight through — esbuild elides
`import type`, so a package missing from `package.json` only surfaces there.

CI (`.github/workflows/ci.yml`) runs those checks and the build on Node 22.13.0
and the current LTS, then runs `scripts/smoke.mjs` — one of each kind of command,
and the MCP server — on the lowest supported release of every Node line from 20 on.
A bundle that builds can still crash on start.

## How a transaction is signed

`createSigner(session, chain).send(tx)` is the only way FibX signs or sends,
whichever path it is on. The design and the reasons are in
`docs/superpowers/specs/2026-12-23-signing-hardening-design.md`. What has to
stay true:

- **The chain id, the nonce and the recipient are ours.** Never hand a
  transaction to viem's `prepareTransactionRequest`: it asks the RPC to fill it
  in, and through 2.47 signed the chain id that came back.
- **The hash exists before the broadcast.** After it, an error that is not a
  node's refusal is `TX_UNCONFIRMED` and carries the hash. "Failed, retry" there
  pays twice. A refusal is known by its words (`refusesTransaction` in `rpc.ts`),
  never by its code: gateways report their own timeouts under the same ones.
- **The policy check and the record in `activity.jsonl` happen under one lock.**
  The CLI and the MCP server run at once and share the 24-hour limits. What was
  signed counts for good: a node's refusal is not a reason to give it back, since
  that node holds the signed bytes.
- **`previewTransactions` asks the policy too**, so a simulation does not promise
  what signing will refuse.

## Landmines

**The real config directory holds a live wallet**
(`~/Library/Preferences/fibx-nodejs`): the session, the encrypted private key and
the WalletConnect pairing. `src/testing/setup.ts` replaces `env-paths` before
every test file, so a test gets a directory of its own without asking; do not
remove it from `vitest.config.ts`. It does not reach a process you start, and
neither variable is enough alone: `env-paths` ignores `XDG_CONFIG_HOME` on macOS
and prefers it to `HOME` on Linux. So anything run by hand or spawned gets an
environment built from nothing: `env -i PATH="$PATH" HOME="$(mktemp -d)" node …`.
`pnpm dev` without that uses the real wallet.

**Tests run the real code against `FakeNetwork`** (`src/testing/network.ts`), an
in-memory chain and Fibrous API behind `fetch`. `network.sent` is what was
signed, read back from the bytes. Prefer it to mocking modules: mocks of the
signing path passed for months while ERC-20 `send` could not work at all.

**Do not run `auth connect`, `auth login` or `auth setup` while testing.** Two
of them open a real WalletConnect pairing or send a real OTP email.

**`allowedDestinations` does not bound who receives tokens.** It checks a
transaction's `to`, which for a token is its contract. `allowedRecipients` does,
because `policy/decode.ts` reads the calldata. The docs have claimed the former
twice; do not reintroduce it.

**A transaction the policy cannot read is `unknown`, and is never signed**, with or
without a policy. A new kind of transaction has to be taught to `policy/decode.ts`
first.

**`loosens()` decides what an agent may change on its own.** A new rule has to be
added there as well as to the evaluator: one it does not compare is one an agent
can lift.

**`loadPolicy()` returns three states, not two:** `Policy | null | "unreadable"`.
"Absent" permits everything; "unreadable" refuses everything. Collapsing them is
a fail-open, and it has happened twice. `readPolicyReport()` has the three spelled
out for whoever shows a policy.

**The dev host shows the built widget, not the source.** Its iframe loads
`ui/dist/index.html`, built once when `pnpm dev:ui` starts; Vite's HMR covers
only the host page. After editing anything under `ui/src`, run `pnpm build:ui`
and reload, or the change is invisible. The document and the bundle have byte
budgets in `scripts/check-bundle.mjs`; keep the widget's dependencies to what
`ui/src` already imports, and import nothing into it that pulls in viem.

**`fibx send` simulates before it signs.** On an address with no gas money the
simulation fails at `eth_estimateGas` before the policy is consulted, so an
empty throwaway wallet cannot demonstrate a policy refusal through the CLI.

**Sibling repos are checked out inside this one** (`fibx-server/`,
`fibx-skills/`, `fibx-telegram-bot/`, all gitignored) and get caught by this
repo's pnpm workspace. They carry their own `.npmrc`; `--ignore-workspace` may
be needed.

**A tool's handler returns data and throws; `asTool` speaks MCP**
(`src/mcp/tools/as-tool.ts`). A failure is `isError: true` with
`{ success: false, error, code, details? }` as JSON text, and the host still
draws the `ui://` document bound to the tool, so the widget checks for it before
drawing anything. A tool that sends is registered with `asWriteTool`, which keeps
the answer to a cancelled call for the next identical one.

**A tool's `readOnlyHint` is load-bearing.** `--read-only` serves whatever has
it, and hosts run those without asking.

**The server speaks the MCP protocol up to 2025-11-25, and not 2026-07-28.** The
SDK (v2) could serve both, with `serveStdio`. The newer one has no `initialize`: a
host says what it can do in each request, and a server asks the user by returning
the question and being called again. The question before a policy is loosened
(`src/mcp/consent.ts`) and the card's own tools (`registerAppActions`) are built on
the older way, so a host that was offered the newer one would lose both. One that
prefers it falls back by itself.

## How work is done here

Design and planning artifacts live in git and are meant to be read:

- `docs/superpowers/specs/` — designs, one per phase, written before code
- `docs/superpowers/plans/` — implementation plans, task by task
- `CHANGELOG.md` — what each release changed, for users

Substantial work goes through the superpowers skills: brainstorming to a spec,
`writing-plans` to a plan, `subagent-driven-development` to execute it — one
implementer subagent per task, a review after each. A run's ledger lives at
`.superpowers/sdd/<plan-name>/progress.md`, which is **gitignored scratch and
dies with its worktree**; anything that must survive belongs in this file, the
spec or plan it concerns, or a code comment beside what it explains.

Isolated work happens in `.claude/worktrees/`, also gitignored.

## Releasing

`CONTRIBUTING.md` has the steps. A pushed `v*` tag publishes from GitHub Actions
with provenance once the maintainer approves it; the MCP registry step is by hand
and needs `fibrous-mcp-key.pem` (gitignored, local only). The published name is
`finance.fibrous/fibx`, and `package.json`'s `mcpName` must match `server.json`'s
`name` exactly. `node scripts/check-release.mjs` checks that everything agrees.

## The ecosystem

Four repositories under `Fibrous-Finance`:

1. **fibx** — this one. CLI + stdio MCP server.
2. **fibx-server** — Hono, Privy proxy. Email OTP to an app-managed wallet with
   a server-side Privy signing policy, then an HS256 JWT. No database; Privy
   `custom_metadata` is the only datastore. On AWS App Runner, which rolls a
   failed deployment back without a word: what is live is what `GET /` says, not
   `main`. Wallets made before 0.4.0 went live have no Privy policy.
3. **fibx-telegram-bot** — Telegraf, bring-your-own-key, one isolated MCP
   process per user.
4. **fibx-skills** — prompt-based `SKILL.md` files.
