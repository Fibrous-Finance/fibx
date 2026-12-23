# Contributing to FibX

Bug reports and feature requests go through the
[issue forms](https://github.com/Fibrous-Finance/fibx/issues/new/choose), and
security problems through [SECURITY.md](SECURITY.md). For anything larger than a
fix, open an issue before you write the code.
The [Code of Conduct](CODE_OF_CONDUCT.md) applies.

## Setup

You need Node `^22.18.0 || ^24.11.0 || >=26.0.0` and pnpm 10. That is a different
range from the one users need (`engines` in `package.json`), because the build
tools set their own.

```bash
git clone https://github.com/Fibrous-Finance/fibx.git
cd fibx
pnpm install
pnpm build

try=$(mktemp -d)
env -i PATH="$PATH" HOME="$try" node dist/index.js --help
```

Run FibX by hand that way, with an empty environment and a temporary home, so what
you try cannot reach a wallet you use. Setting only `HOME` is not enough: on Linux,
`XDG_CONFIG_HOME` still leads to the real config directory.

## Commands

```bash
pnpm test                       # type-checks and builds the widget, then runs vitest
pnpm vitest run <file>          # one test file
pnpm typecheck                  # src/ and ui/
pnpm lint                       # ESLint
pnpm format                     # Prettier; format:check only reports
pnpm dev <command>              # runs the CLI from src/, with .env if there is one
pnpm build                      # the widget, the bundle, then scripts/check-bundle.mjs
node scripts/smoke.mjs          # starts the built CLI and MCP server
node scripts/check-release.mjs  # do the version numbers and the changelog agree?
pnpm dev:ui                     # the widget in a local host, against fixtures
```

`pnpm dev` uses your real config directory, and so your real wallet. To keep it
out, put `env -i PATH="$PATH" HOME="$try"` in front, as above. `pnpm dev mcp-start`
serves the built widget, so run `pnpm build:ui` first. An MCP client needs
`pnpm --silent dev mcp-start`, because pnpm otherwise prints to the same stdout.

`pnpm dev:ui:bridge` connects the same host to the real server and your real
wallet. **A Swap pressed there is a real swap.**

The dev host shows the built widget. After an edit under `ui/src`, run
`pnpm build:ui` and reload.

## Constraints

- **`package.json` has no `dependencies`.** Everything is bundled into
  `dist/index.js`, so `npx fibx` downloads one package. New packages go in
  `devDependencies`. The build fails if one has a licence nobody has read, needs
  a newer Node than `engines` promises, or puts the bundle over its size budget.
- **No package version younger than a week** (`minimumReleaseAge` in
  `pnpm-workspace.yaml`), because everything in the bundle runs on machines that
  hold keys.
- **ESM only.** Imports carry the `.js` extension, also for TypeScript files.
- **Tabs, double quotes, semicolons.** Prettier and ESLint decide.
- **Tests are vitest**, in `<name>.test.ts` beside the source.
- **GitHub Actions are pinned to a full commit SHA**, with the release in a
  comment.

## Tests must not touch your wallet

The real config directory (`~/Library/Preferences/fibx-nodejs` on macOS) holds
the session, the encrypted private key, the WalletConnect pairing and the
policy. A test that forgets this can delete them.

- **`src/testing/setup.ts` gives every test file a directory of its own**, by
  replacing `env-paths` before anything loads. Keep it in `vitest.config.ts`.
- **Anything you run by hand, or start from a test or a script, gets an environment
  built from nothing**: `env -i PATH="$PATH" HOME="$(mktemp -d)"`. `env-paths`
  reads `XDG_CONFIG_HOME` before `HOME` on Linux and ignores it on macOS, so
  changing one variable protects only one of them.
- **Do not run `auth connect`, `auth login` or `auth setup` to test something.**
  They open a real WalletConnect pairing or send a real email.
- **Do not let a test reach a real chain.** Run the code against `FakeNetwork`
  (`src/testing/network.ts`), and check `network.sent`: what was signed, read back
  from its bytes.

## Commits and pull requests

Commit subjects follow the history: a type, an optional scope, a colon, and what
changed for someone who uses it.

```text
fix: say confirmed only after a successful receipt, and fail on a revert
fix(ui): the newest request wins, and a swap in flight locks the shell
```

The types in use are `feat`, `fix`, `docs`, `test`, `refactor`, `perf`, `style`,
`build`, `ci` and `chore`. Put the reason in the body when the subject does not
make it obvious.

Add user-visible changes to `[Unreleased]` in `CHANGELOG.md`. CI runs every
check above on the oldest supported Node 22 and the current LTS, then runs
`scripts/smoke.mjs` on the lowest supported release of every Node line from 20 on.

## Releasing

For the maintainer. A pushed `v*` tag runs
[`release.yml`](.github/workflows/release.yml): it checks and packs, waits for
your approval, publishes to npm with provenance, then creates the GitHub release
with the changelog section and an SBOM.

### One-time setup

Until both parts exist, nothing can be published.

1. The `release` environment on GitHub, with you as required reviewer and only
   `v*` tags allowed to deploy. In the repository: **Settings → Environments →
   New environment**, or:

    ```bash
    gh api -X PUT repos/Fibrous-Finance/fibx/environments/release --input - <<JSON
    {
      "reviewers": [{ "type": "User", "id": $(gh api user --jq .id) }],
      "prevent_self_review": false,
      "deployment_branch_policy": { "protected_branches": false, "custom_branch_policies": true }
    }
    JSON
    gh api -X POST repos/Fibrous-Finance/fibx/environments/release/deployment-branch-policies \
      -f name='v*' -f type=tag
    ```

2. The trusted publisher on npm. **Do this on the day of the first release: a new
   one expires if it has not published within 2 days.** On npmjs.com:
   **fibx → Settings → Trusted publishing → GitHub Actions**, with organization
   `Fibrous-Finance`, repository `fibx`, workflow `release.yml`, environment
   `release` and `npm publish` allowed. Or, with npm 11.15 or later:

    ```bash
    npm trust github fibx --repo Fibrous-Finance/fibx --file release.yml --env release --allow-publish
    ```

3. After the first release has gone through: **fibx → Settings → Publishing
   access → Require two-factor authentication and disallow tokens**, and revoke
   any npm tokens you no longer need.

### Each release

1. Set the new version in `package.json` and in **both** places in
   `server.json`. In `CHANGELOG.md`, put `## [X.Y.Z] — YYYY-MM-DD` under
   `## [Unreleased]`, above the entries. That section becomes the release text.
2. Run `node scripts/check-release.mjs`, merge to `main`, and wait for CI to
   pass there.
3. Tag that commit and push the tag:

    ```bash
    git tag vX.Y.Z
    git push origin vX.Y.Z
    ```

4. When the checks have passed, approve the `release` deployment on the
   workflow's page. If a job fails after that, use **Re-run failed jobs**, not
   "Re-run all jobs". A publish that npm already has is skipped when it is the same
   tarball, and fails when it is not. npm can take a few minutes to show a new
   version, so if the re-run is refused as a duplicate, wait and try again.
5. When `npm view fibx version` shows the new version, publish to the MCP
   registry, as below.

### The MCP registry, by hand

The registry's GitHub login covers `io.github.*` names only. FibX is
`finance.fibrous/fibx`, which is proven by a DNS record on `fibrous.finance` and
the matching private key, `fibrous-mcp-key.pem`. That key can publish under the
whole `finance.fibrous` namespace, so it stays on the maintainer's machine and
out of GitHub.

Both files are gitignored. You need OpenSSL 3 (`brew install openssl@3`; the one
macOS ships cannot read the key) and a current
[`mcp-publisher`](https://github.com/modelcontextprotocol/registry/releases):
older ones, 1.8.0 included, do not read `MCP_PRIVATE_KEY`.

```bash
MCP_PRIVATE_KEY="$("$(brew --prefix openssl@3)/bin/openssl" pkey -in fibrous-mcp-key.pem -noout -text \
  | sed -n '/priv:/,/pub:/p' | sed '1d;$d' | tr -d ' :\n')" \
  ./mcp-publisher login dns --domain fibrous.finance
./mcp-publisher publish
```
