# Security

FibX signs transactions with real money, so please report problems privately.

## Reporting

Use [GitHub's private report form](https://github.com/Fibrous-Finance/fibx/security/advisories/new).
Do not open a public issue.

Say which version, which signing path (WalletConnect, Privy or an imported key)
and which surface (CLI, MCP server or the app), with the steps to reproduce.
Use a throwaway wallet. Never send a private key, `session.json` or
`encryption-key`, not even in a private report.

One person maintains FibX. Expect a first answer within 5 working days and an
assessment within 14. A fix that protects funds goes ahead of everything else.
You will be credited in the advisory unless you prefer not to be. Please keep
the details private until a fix is published, or for 90 days.

If your key may already be exposed, move the funds first and report afterwards.

## Supported versions

Only the latest release on npm gets fixes. FibX is below 1.0 and older versions
are not patched.

## In scope

- **A policy bypass.** A transaction is signed that the local signing policy
  should have refused, on any signing path. So is a policy file that cannot be
  read and is treated as no policy.
- **An agent loosening the policy over MCP** without a person confirming it.
- **Signing something other than what was asked**: another token, amount,
  recipient, spender, chain or contract, or a minimum received below the one
  shown. This includes a hostile response from the Fibrous API, fibx-server or
  an RPC endpoint that FibX should have rejected.
- **Disclosure of a key or token**: a private key, a session token, the
  encryption key, WalletConnect pairing data or an API key inside an RPC URL,
  in output, logs, errors, tool results or files other users can read.
- **Untrusted text that takes control**, such as a token name that runs code in
  the app or changes what the terminal shows.
- **The release itself**: the workflows here, or a published package that does
  not match this source.

## Out of scope

- **An attacker who already runs code as your OS user.** The key that decrypts
  `session.json` is in the same config directory, so that attacker can read
  both.
- **An agent with a shell on your machine.** It can read the same files, edit
  the policy file and run the CLI. The policy limits an agent that has only the
  MCP tools. For an agent with a shell, use WalletConnect, where each
  transaction is approved on your phone, or keep little in the wallet.
- A bad trade that stays inside the limits you accepted, and losses from price
  movement, a token's own contract, or a protocol FibX calls.
- Vulnerabilities in Fibrous, Aave, Privy or WalletConnect themselves. Report
  those to them. For the backend, use
  [fibx-server](https://github.com/Fibrous-Finance/fibx-server).
- A scanner's report about a development dependency, without a path to the
  published package.

## Checking a release

Versions published by the release workflow carry npm provenance, which links the
package to the commit and the workflow run that built it. It is shown on the
[npm page](https://www.npmjs.com/package/fibx), and `npm audit signatures`
verifies it for an installed copy. Versions up to 0.10.2 were published by hand
and have none.

Each GitHub release after 0.10.2 has an SBOM (`fibx-<version>.cdx.json`, CycloneDX) listing
the packages bundled into `dist/index.js`. Scanners cannot see them in
`package.json`, because FibX declares no runtime dependencies.
