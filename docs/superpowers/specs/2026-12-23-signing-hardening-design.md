# Signing hardening

Status: implemented in 0.11.0. Written after a full audit of 0.10.2
(security, Aave, widget, docs, consumers, competitors).

## Why

FibX signs on two paths without asking anyone. The audit ran the published
bundle against hostile and flaky endpoints and found that the parts around the
signature were weaker than the signature itself:

- A hostile RPC could change the chain id of a transaction before it was signed
  (`eth_fillTransaction`, viem 2.47). It could also name its own fee: 0.21 ETH
  of gas was signed under a `value` of zero.
- Two parallel tool calls signed the same nonce. One transaction was dropped
  after its hash had been reported as sent.
- A lost reply to a broadcast was reported as "RPC server error — please retry".
- ERC-20 `send` asked the public RPC to sign, so it failed on two of the three
  paths.
- The policy saw `{ chain, to, value }`. No token amount, no recipient, no total:
  a cap of 0.05 ETH per transaction allowed 200 of them, and any amount of USDC.
- An agent could remove the policy that bounds it.
- A client that gave up on a slow call did not stop the next signature.

## Decisions

**One way to send.** `createSigner(session, chain)` is the only code that signs
or broadcasts, for all three paths. It pins the chain id, tries the transaction at
the fee it will sign, applies the policy, records, signs, and only then broadcasts
bytes whose hash it already knows. Every failure after that carries the hash:
`TX_UNCONFIRMED` means "look first", never "try again".

The fee belongs in the trial because a pool can look at it. On Base there are ones
that turn down a high priority fee: without a fee the call passes, and the signed
transaction reverts. Over WalletConnect the fee is the wallet's to set, and somebody
else may pay it, so the trial names none.

**One transaction at a time per chain, across processes.** The CLI and an MCP
server share a wallet and nothing in memory, so the turn is a lock file, and the
next nonce is the highest of the node's pending count and what `activity.jsonl`
says was sent. Monad needs the latter: its nodes show nobody a transaction before
it is in a block. The lock is held until the broadcast is answered, not until the
block. WalletConnect takes no turn: the wallet picks the nonce, and a prompt can
stay open for minutes.

**One endpoint's word is not enough to call a transaction lost.** The first
endpoint can take it, lose the reply, and leave the next one to say "nonce too
low" about it. So a refusal counts as one only when no earlier endpoint could have
accepted the bytes; "already known" is a success; and `not_found` takes every
endpoint that answers. And a refusal is known by its words, not by its code: a
gateway reports that its node timed out under the same `-32000` that geth says
"nonce too low" with, and reading that as "not sent" paid twice.

**A token is what its contract says it is.** The Fibrous list turns a symbol into
an address and an amount into units, so it could turn "1 USDC" into 100, or into
another token. `resolveVerifiedToken` compares symbol and decimals with the
contract, over the chain's RPC. That catches a wrong row, not a counterfeit: a
contract can call itself anything. So the native coin, its wrapped token and USDC
are pinned per chain, and a list that has one of them elsewhere loses that row.
Pinning the rest would freeze a list that changes; what is left is trust in
Fibrous, which also makes the route.

**The policy reads calldata.** `describeMovement` turns a transaction into what
it does with the wallet's money (send, approve, swap, supply, …). FibX builds
every transaction it signs, so each one is exactly one of these; anything else is
`unknown`, and is never signed. On top of that sit token caps,
recipients, slippage, fees and rolling 24-hour limits. The 24-hour ledger is
`activity.jsonl`, written before the signature leaves, under a lock shared by
every FibX process. If it cannot be read or written, nothing that a daily rule
counts is signed.

**What is signed counts.** The amount is not given back when a node refuses the
broadcast. That refusal is the word of the endpoint that now holds the signed
bytes, and it can broadcast them anyway: an early version believed it, and 3 ETH
left under a limit of 1. Only a wallet that declined, or a signer that failed,
gives it back. Of several transactions with one nonce the largest counts, since
only one of them can ever land; a payment that is tried again counts once. Wrapping counts as well, or everything over an ETH limit could
leave as WETH.

**Four rules hold without a policy**, because no use of FibX needs what they
forbid: calldata FibX cannot read is not signed, approvals go to the Fibrous
router or the Aave pool, swaps and Aave actions are for the wallet that signs
them, and a transaction's fee stays under a per-chain ceiling.

**An agent may tighten the policy and may not loosen it.** `loosens(current,
next)` decides. A loosening change, a new RPC endpoint and the deletion of an
imported key go to the person through the client's own dialog (MCP elicitation),
and are refused with the CLI command where a client has none. The app's buttons
are a person, so they call app-only twins of those tools, which exist only for a
host that declares MCP Apps and therefore hides them from its model.

**The price someone saw is the price that binds.** `min_received` carries a
quote's floor into the swap, and it survives the approval. Slippage cannot do
this: it is measured from the price at the moment of the swap. Price impact over
15%, or unknown, needs an explicit override, because slippage protects nobody
from a quote that was bad to begin with (a live 50 ETH → DAI quote lost 18%). It
is measured against the token list's prices, never the route's own: a route that
may price itself is always a good one. Trades under a dollar are exempt, by the
larger of the two prices for the token sold.

**Nothing is approved for a swap that cannot happen.** Balance, price and policy
are checked for the swap before the approval is signed, and what goes wrong after
it names the approval that is left.

**A cancelled call signs nothing more, and is not repeated by accident.** The
client's abort signal is checked before every signature. An identical call that
comes while the first is still running waits for it, and one that comes later
finds its result; either way it is told what became of the first and sends
nothing. "Identical" compares tokens by address and amounts by value, since a
model spells the second call differently. While the first call is running and its
client has not said that it gave up, the second one is refused.

Not every client says so: the Python SDK 1.x times out in silence, and agents on
it call again by themselves. So the answer of a call that took over 4 seconds is
kept for ten minutes, although it was probably heard. The price is one extra call
for whoever does want the same payment twice in that time, and the answer says
how. The app knows what it has shown, and makes that extra call itself.

**One error dictionary.** `explainError` classifies by error type and RPC code,
never by matching text: the old matcher looked for 429 or 503 anywhere in the
message, calldata included, and told the caller to retry.

## Boundaries

- The policy file, the key and the log belong to the user and stay on their
  machine. Anything that can write to that directory can change the policy; the
  policy bounds what FibX signs, not malware.
- An app-only tool is hidden from the model by the host. A host that declares
  MCP Apps and does not hide it is outside what FibX can enforce.
- Approvals given to other contracts are not listed: finding them takes an
  indexer.
- Network fees have a ceiling per transaction and do not count towards the daily
  limits, so a long run of transactions can spend more on fees than those say.

## Not done, on purpose

- **MCP revision 2026-07-28.** The SDK is v2 since 0.11.1, but the server speaks
  the 2025 protocol only. In the newer one a server asks the user by ending the call
  with the question, and learns from each request what the host can do. The question
  before a loosened policy, and the card's buttons for the policy and the wallet, are
  built on the older way. A host that took the newer one would lose them.
- **`outputSchema`.** The SDK turns a result that does not match into an error,
  which for a write would hide the hash of a transaction that went out.
- **ENS and Basenames.** They add an endpoint that decides where money goes.
- **Aave eMode and collateral switches.**
