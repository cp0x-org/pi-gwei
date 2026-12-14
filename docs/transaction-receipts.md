# Tracking a submitted transaction

The current form describes a draft. A transaction that already has a hash
belongs to the account and chain that submitted it. A form reset never
settles an operation. An RPC error does not prove a revert.

| Stage | Evidence | Behaviour |
|---|---|---|
| Draft | Selected chain, owner and intended action | Validate the wallet context and reject a second submission while the first is unresolved. |
| Wallet prompt | Submission in progress, no hash yet | Keep a synchronous lock. A refusal releases it without adding a transaction. |
| Submitted | Original hash and intent | Save before waiting. Observe on the original network even after navigation. |
| Observation unavailable | RPC timeout, error or ambiguous receipt | Keep the hash visible and offer a read-only status check. No extra signature. |
| Replacement | Verified sender, nonce, block, call fingerprint and receipt | Keep both hashes. A fee-only replacement continues the original action. A cancellation or different action cannot confirm it. |
| Final | Receipt with a matching transaction hash | Distinguish a successful receipt and a revert. Refresh relevant balances. |
| Reload | Same browser tab | Restore by chain, account and action scope. Never reconstruct a wallet request from storage. A manual check can only read a receipt. |
| Storage unavailable | Browser rejects a storage operation | Keep the in-memory record and indicate that reload recovery is unavailable. |

Verify the sender even when the original transaction becomes visible during a retry.
Retain its nonce, observed
block and a fingerprint of recipient, value and input. After an outage, look
up the block that consumed the nonce and check the sender, hash, receipt and
block again. No verified nonce means no automatic attribution of a different
hash. Continue checking the original hash or report the observation as unknown.
A replacement must match the mined receipt, including its status and block.
Keep the original binding when a provider returns a contradictory or incomplete
receipt, so a subsequent check can verify the same nonce.

The RPC must report the original network before recovery and after
the block read. The transaction, receipt and containing block must agree.
Search for a consumed nonce backwards from the latest block, then narrow
the resulting interval. Verify the transaction again after a reload.
A storage warning lasts only while the in-memory state is newer than
the last successful write.

## Connected Safe

The Safe connector returns a Safe operation ID. Keep it with the exact
application intent, separately from the execution transaction hash. Ask
the same Safe for `wallet_getCallsStatus` on a read-only retry. No recovery
step requests another signature. Only a verified execution hash links to
the network explorer.

| Observation | Decision |
| --- | --- |
| Direct account, including an EIP-7702 delegation indicator | Track the ordinary transaction and replacement nonce. |
| Safe connector | Verify the connected account and network before signing and when looking up execution. |
| Other contract account | Decline before the signature. An ordinary sender check cannot prove this operation. |
| Queued | Keep the lock. Other Safe owners may still need to sign or execute. |
| Disconnected, timed out, missing event, mismatched network or contradictory receipt | Keep the ID and expose a read-only retry. Never time out a signature request on this path. |
| Cancelled by the wallet | Recompute the operation hash with the Safe contract at the supplied nonce. Check the block that consumed that nonce for a different operation. Keep the original ID without an explorer link. Incomplete proof leaves the action locked. |
| Several operations executed together | Select a unique matching Safe ID. Accept the product event only in its interval, after the preceding Safe execution and before the matching one. |
| Mined executor transaction | Verify the containing block, receipt, executor and Safe event for the submitted ID. A failed Safe call is a failed operation even if the executor transaction succeeded. |
| Successful Safe execution | Require a matching SubdomainRegistered event from the registrar with the submitted parent, name, buyer, recipient, fee currency and amount. |

The [Safe provider](https://github.com/safe-global/safe-apps-sdk/blob/main/packages/safe-apps-provider/src/provider.ts)
supplies an execution candidate. The event hash is in the event data in
[Safe 1.3](https://github.com/safe-global/safe-smart-account/blob/v1.3.0/contracts/GnosisSafe.sol)
and indexed in [Safe 1.4](https://github.com/safe-global/safe-smart-account/blob/v1.4.1/contracts/Safe.sol)
and [Safe 1.5](https://github.com/safe-global/safe-smart-account/blob/v1.5.0/contracts/interfaces/ISafe.sol).

Serve manifest.json and favicon.png from the application root with a CORS
header for Safe. The included static server configuration covers these two
resources. Add the app in Safe using the site origin and connect the Safe
connector in the embedded application.

Offline checks cover rejection before a hash, a synchronous double click, a
timeout, reload, owner and network changes, late confirmation, cancellation,
replacement and a reverted receipt. No account credentials or live writes.

## Delegated accounts and canonical observations

| Operation | Evidence required | Unavailable or conflicting evidence |
| --- | --- | --- |
| Regular or direct delegated transaction | Original signer, nonce and call fingerprint, plus canonical inclusion | Keep the original operation pending. |
| Sponsored [EIP-7702](https://eips.ethereum.org/EIPS/eip-7702) transaction | The exact wallet-returned hash in its block, the executor in both transaction and receipt, and one matching product event for the delegated account, target and amounts | Never substitute the sponsor's nonce or infer product success from an outer success. Retry the original hash without signing. |
| A direct delegated nonce is consumed by another sender | Verify the count on the canonical parent and child and the complete block. Exclude an original or replacement from this sender. | Without that proof the outcome stays unknown. Invalidation never assigns the other sender's hash to this request. |
| Safe cancellation | Compare contract nonces by parent and child block hashes using [EIP-1898](https://eips.ethereum.org/EIPS/eip-1898). Check the execution events of that same block. | A noncanonical or unsupported historical lookup cannot release the lock. Each read has its own deadline. |
| Safe execution in a batch | Require consecutive log indices in full receipts, a single execution of the requested ID and an exact product event inside its own interval. | Ignore unrelated fees or other token operations. Reject competing evidence. |
| First sponsorship on an account without code | Save the intended action before watching. Require delegation code at the canonical receipt block and the exact product event on success. | Missing historical code or a different contract cannot release the submission. |
| Late propagation or replacement | Let the receipt observer discover the original sender. Store a nonce only for a transaction from the submitting account. | Reload uses the same hash and proof. The sponsor's replacement cannot stand in for the returned hash. |
| Conflicting amounts or status | Distinguish unrelated operations from events for the same action with conflicting amounts. A reverted outer transaction cannot retain execution events. | Keep the submission unresolved. Only filtered cancellation queries may have nonconsecutive indices. |

Direct receipts, recovered replacements, sponsored receipts and Safe
transactions all check the order, block and transaction identity of logs.
Record the nonce and call fingerprint immediately when an original transaction
from the submitting account becomes visible. A repeated observation of the
same sponsor transaction through the wallet library still requires the same
receipt and product evidence. A different sponsor hash cannot be accepted.

Only the connected Safe path accepts a contract wallet without a delegation
indicator. An expired wallet status lookup exposes a read-only retry. It
cannot time out a signature request or truncate a sequence of successful
historical reads.

## Account and receipt identity

Reject an explicitly different transaction chain before retaining the
sender's nonce. If the first readable evidence is the block containing the
original, keep the verified call before checking the execution logs.
Compare hashes as bytes regardless of hexadecimal letter case. The block,
transaction, receipt and events must agree on any supplied transaction
positions. Conflicting evidence remains pending.

Before a signature, reject explicit smart-wallet modes that would deploy
an unsupported contract on first use. The pinned Coinbase SDK exposes
different signer shapes for WalletLink and its smart wallet. The test uses
both installed prototypes. An opaque provider with no account-type signal
and an empty-code address cannot be distinguished from a direct account
in advance. It still needs verified execution evidence after submission.

A valid direct lookup returning after the read deadline can only fill
missing evidence for the same unresolved hash. It cannot change the
operation status, replace a proof, reopen a completed call or sign.
When a fresh retry and a late read overlap, the retry keeps this evidence.
