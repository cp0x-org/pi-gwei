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

Offline checks cover rejection before a hash, a synchronous double click, a
timeout, reload, owner and network changes, late confirmation, cancellation,
replacement and a reverted receipt. No account credentials or live writes.
