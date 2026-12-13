import { keccak256, stringToHex, type Address, type Client, type Hash, type TransactionReceipt } from 'viem';
import { waitForTransactionReceipt } from 'viem/actions';
import type { Lookup, Proof, Wait } from './receipts';

type Transaction = {
  hash: Hash;
  from: Address;
  to: Address | null;
  nonce: number;
  input: Hash;
  value: bigint;
  blockNumber: bigint | null;
  blockHash?: Hash | null;
  transactionIndex?: number | null;
};
type Receipt = {
  logs: TransactionReceipt['logs'];
  from: Address;
  transactionHash: Hash;
  blockHash: Hash;
  blockNumber: bigint;
  status: 'success' | 'reverted';
};
type Reader = {
  getChainId: () => Promise<number>;
  getTransaction: (args: { hash: Hash }) => Promise<Transaction>;
  getBlockNumber: () => Promise<bigint>;
  getTransactionCount: (
    args: { address: Address; blockNumber: bigint } | { address: Address; blockHash: Hash; requireCanonical: true }
  ) => Promise<number>;
  getBlockTransactionCount: (args: { blockHash: Hash }) => Promise<number>;
  getBlock: (args: {
    blockNumber: bigint;
    includeTransactions: true;
  }) => Promise<{ number: bigint; hash: Hash; parentHash: Hash; transactions: Transaction[] }>;
  getTransactionReceipt: (args: { hash: Hash }) => Promise<Receipt>;
};
type Options = Parameters<Wait>[0];

function fingerprint(tx: Transaction) {
  return keccak256(stringToHex([tx.to?.toLowerCase(), tx.value.toString(), tx.input.toLowerCase()].join(':')));
}

function sameSender(tx: { from: Address }, owner: Address) {
  return tx.from?.toLowerCase() === owner.toLowerCase();
}

function verifyOriginal(tx: Transaction, hash: Hash, binding: Lookup) {
  if (!sameSender(tx, binding.owner) || tx.hash !== hash || !Number.isSafeInteger(tx.nonce) || tx.nonce < 0) {
    throw Error('Transaction does not match its sender and hash');
  }
  const digest = fingerprint(tx);
  if (binding.proof && (binding.proof.nonce !== tx.nonce || binding.proof.fingerprint !== digest)) {
    throw Error('Transaction conflicts with the saved operation');
  }
  return { nonce: tx.nonce, fingerprint: digest };
}

async function rememberOriginal(client: Reader, tx: Transaction, hash: Hash, binding: Lookup) {
  const evidence = verifyOriginal(tx, hash, binding);
  if (binding.proof && binding.proof.height !== '0') return;
  // The nonce and fingerprint are sufficient to start recovery. Save them
  // before the height RPC, so a reload during that call cannot lose them.
  if (!binding.proof) binding.remember({ ...evidence, height: String(tx.blockNumber ?? 0n) });
  if (tx.blockNumber == null || binding.proof) {
    const height = tx.blockNumber ?? (await client.getBlockNumber().catch(() => 0n));
    if (height > 0n) binding.remember({ ...evidence, height: String(height) });
  }
}

const validBlockHash = (value: unknown): value is Hash =>
  typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value) && !/^0x0+$/i.test(value);

async function verifyNetwork(client: Reader, binding: Lookup) {
  if (!Number.isSafeInteger(binding.chainId) || binding.chainId <= 0 || (await client.getChainId()) !== binding.chainId)
    throw Error('RPC is not on the submitting network');
}

function assertBlock(block: { number: bigint; hash: Hash }, tx: Transaction) {
  if (
    typeof block.number !== 'bigint' ||
    block.number < 0n ||
    !validBlockHash(block.hash) ||
    tx.blockNumber !== block.number ||
    tx.blockHash !== block.hash
  )
    throw Error('Conflicting mined block');
}

// Always read the containing block, including for a receipt returned before
// the watcher has loaded the original transaction.
export async function included(client: Reader, receipt: Receipt) {
  if (typeof receipt.blockNumber !== 'bigint' || receipt.blockNumber < 0n || !validBlockHash(receipt.blockHash))
    throw Error('Missing mined block');
  const block = await client.getBlock({ blockNumber: receipt.blockNumber, includeTransactions: true });
  const rows = block.transactions.filter((tx) => tx.hash === receipt.transactionHash);
  if (block.number !== receipt.blockNumber || block.hash !== receipt.blockHash || rows.length !== 1)
    throw Error('Transaction not in the receipt block');
  assertBlock(block, rows[0]);
  return rows[0];
}

export function orderedEvents(logs: TransactionReceipt['logs'], complete = false) {
  let previous = -1;
  for (const row of logs) {
    if (!Number.isSafeInteger(row.logIndex) || row.logIndex <= previous || (complete && previous >= 0 && row.logIndex !== previous + 1))
      throw Error('Conflicting log order.');
    previous = row.logIndex;
  }
}

export function verifyLogIdentity(receipt: Receipt) {
  if (!Array.isArray(receipt.logs)) throw Error('Missing receipt logs.');
  orderedEvents(receipt.logs, true);
  for (const row of receipt.logs) {
    if (
      row.removed ||
      row.transactionHash?.toLowerCase() !== receipt.transactionHash.toLowerCase() ||
      row.blockNumber !== receipt.blockNumber ||
      row.blockHash?.toLowerCase() !== receipt.blockHash.toLowerCase()
    )
      throw Error('Conflicting event identity.');
  }
}

export function sameTransaction(a: Transaction, b: Transaction) {
  return (
    a.hash === b.hash &&
    sameSender(a, b.from) &&
    Number.isSafeInteger(a.nonce) &&
    a.nonce >= 0 &&
    a.nonce === b.nonce &&
    fingerprint(a) === fingerprint(b)
  );
}

function verifyMined(tx: Transaction, receipt: Receipt, options: Options, owner: Address, proof: Proof) {
  if (
    (receipt.status !== 'success' && receipt.status !== 'reverted') ||
    !sameSender(receipt, owner) ||
    !sameSender(tx, owner) ||
    tx.nonce !== proof.nonce ||
    tx.hash !== receipt.transactionHash ||
    tx.blockNumber == null ||
    tx.blockNumber !== receipt.blockNumber ||
    !validBlockHash(tx.blockHash) ||
    tx.blockHash !== receipt.blockHash
  )
    throw Error('Conflicting replacement receipt');
  verifyLogIdentity(receipt);
  const sameIntent = fingerprint(tx) === proof.fingerprint;
  if (tx.hash === options.hash) {
    if (!sameIntent) throw Error('Conflicting transaction input');
    return receipt;
  }
  const reason = sameIntent
    ? 'repriced'
    : tx.to?.toLowerCase() === owner.toLowerCase() && tx.value === 0n && tx.input === '0x'
      ? 'cancelled'
      : 'replaced';
  options.onReplaced({ reason, transaction: tx, transactionReceipt: receipt, replacedTransaction: { hash: options.hash } });
  return receipt;
}

// A height saved at submission is a hint. It may be missing, post-date
// the replacement or no longer be in the provider's state window.
export async function nonceBlock(tip: bigint, consumed: (height: bigint) => Promise<boolean>, hint = 0n) {
  if (tip < 0n || !(await consumed(tip))) return;
  let high = tip;
  let low = 0n;
  for (let distance = 1n; high > 0n; distance *= 2n) {
    let probe = distance < tip ? tip - distance : 0n;
    if (probe < hint && hint < high) probe = hint;
    // A pruned probe is only a lower bound on readable history. The
    // caller must still verify a transaction or a nonce transition.
    if (!(await consumed(probe).catch(() => false))) {
      low = probe + 1n;
      break;
    }
    high = probe;
  }
  while (low < high) {
    const mid = (low + high) / 2n;
    if (await consumed(mid).catch(() => false)) high = mid;
    else low = mid + 1n;
  }
  return low;
}

// A sponsored authorization may consume a delegated account's nonce
// without a transaction from that sender. This proves invalidation only.
async function consumedByOther(client: Reader, block: Awaited<ReturnType<Reader['getBlock']>>, binding: Lookup, original: Hash) {
  const { proof, owner } = binding;
  if (!binding.delegated || !proof || !validBlockHash(block.parentHash) || block.hash === block.parentHash || block.number <= 0n)
    return false;
  const [before, after, count] = await Promise.all([
    client.getTransactionCount({ address: owner, blockHash: block.parentHash, requireCanonical: true }),
    client.getTransactionCount({ address: owner, blockHash: block.hash, requireCanonical: true }),
    client.getBlockTransactionCount({ blockHash: block.hash })
  ]);
  if (
    !Number.isSafeInteger(before) ||
    before < 0 ||
    !Number.isSafeInteger(after) ||
    before > proof.nonce ||
    after <= proof.nonce ||
    !count ||
    count !== block.transactions.length
  )
    return false;
  const seen = new Set<string>();
  for (const [index, tx] of block.transactions.entries()) {
    assertBlock(block, tx);
    if (
      !validBlockHash(tx.hash) ||
      seen.has(tx.hash.toLowerCase()) ||
      tx.hash.toLowerCase() === original.toLowerCase() ||
      !/^0x[0-9a-f]{40}$/i.test(tx.from) ||
      !Number.isSafeInteger(tx.nonce) ||
      tx.nonce < 0 ||
      tx.transactionIndex !== index ||
      (sameSender(tx, owner) && tx.nonce === proof.nonce)
    )
      return false;
    seen.add(tx.hash.toLowerCase());
  }
  await verifyNetwork(client, binding);
  return true;
}

export async function recoverByNonce(client: Reader, options: Options, binding: Lookup, observe?: (tx: Transaction) => void) {
  await verifyNetwork(client, binding);
  const { owner, proof } = binding;
  if (!proof) {
    const tx = await client.getTransaction({ hash: options.hash }).catch(() => undefined);
    if (!tx) return;
    observe?.(tx);
    await rememberOriginal(client, tx, options.hash, binding);
    return;
  }

  let tx: Transaction;
  let receipt: Receipt;
  try {
    const count = async (blockNumber: bigint) => {
      const value = await client.getTransactionCount({ address: owner, blockNumber });
      if (!Number.isSafeInteger(value) || value < 0) throw Error('Invalid nonce evidence');
      return value;
    };
    const low = await nonceBlock(
      await client.getBlockNumber(),
      async (height) => (await count(height)) > proof.nonce,
      BigInt(proof.height)
    );
    if (low === undefined) return;
    const block = await client.getBlock({ blockNumber: low, includeTransactions: true });
    if (block.number !== low || !validBlockHash(block.hash)) throw Error('Invalid nonce block');
    const candidates = block.transactions.filter(
      (candidate) => sameSender(candidate, owner) && candidate.nonce === proof.nonce && candidate.blockNumber === low
    );
    if (!candidates.length && (await consumedByOther(client, block, binding, options.hash))) {
      return { status: 'invalidated' as const, originalHash: options.hash };
    }
    if (candidates.length !== 1) throw Error('No unique transaction for this nonce');
    tx = candidates[0];
    assertBlock(block, tx);
    receipt = await client.getTransactionReceipt({ hash: tx.hash });
  } catch {
    // A provider without historical state can still serve the original receipt.
    return;
  }
  await verifyNetwork(client, binding);
  return verifyMined(tx, receipt, options, owner, proof);
}

type AccountObservation = {
  original?: Transaction;
  sponsored: (receipt: TransactionReceipt, observed?: Transaction) => Promise<Pick<Receipt, 'transactionHash' | 'status'>>;
};

export async function waitForBoundReceipt(client: Client & Reader, options: Options, binding: Lookup, account?: AccountObservation) {
  let proof = binding.proof;
  let active = true;
  const remember = (evidence: Proof) => {
    if (!active || (proof && (proof.height !== '0' || proof.nonce !== evidence.nonce || proof.fingerprint !== evidence.fingerprint)))
      return;
    proof = evidence;
    binding.remember(evidence);
  };
  let observed: Transaction | undefined;
  const observe = (tx: Transaction) => {
    if (tx.blockNumber == null && tx.blockHash == null) return;
    if (typeof tx.blockNumber !== 'bigint' || !validBlockHash(tx.blockHash) || (observed && observed.blockHash !== tx.blockHash)) {
      throw Error('Contradictory transaction block');
    }
    observed = tx;
  };
  if (account && !proof) {
    // The account observer has already verified this network. Save its
    // direct finding before another RPC. Viem retries a missed lookup.
    if (account.original) {
      observe(account.original);
      await rememberOriginal(client, account.original, options.hash, { ...binding, remember });
    }
  } else {
    const recovered = await recoverByNonce(client, options, { ...binding, remember }, observe);
    if (recovered) return recovered;
  }
  let conflict = false;
  let replacement: Transaction | undefined;
  let sponsor: Transaction | undefined;
  // Observe viem's own retries. A pending transaction may propagate to this RPC
  // only after the first lookup. Never mutate the shared wallet client.
  const reader = {
    ...client,
    uid: client.uid + ':receipts:' + binding.owner.toLowerCase(),
    getTransaction: async ({ hash }: { hash: Hash }) => {
      const tx = await client.getTransaction({ hash });
      try {
        if (tx.hash !== options.hash || (sponsor && !sameTransaction(tx, sponsor))) throw Error('Conflicting transaction identity');
        observe(tx);
        if (account && !proof && !sameSender(tx, binding.owner)) {
          if (!/^0x[0-9a-f]{40}$/i.test(tx.from)) throw Error('Missing sender');
          sponsor = tx;
        } else {
          await rememberOriginal(client, tx, options.hash, { ...binding, proof, remember });
        }
      } catch {
        conflict = true;
      }
      return tx;
    }
  };
  try {
    const receipt = await waitForTransactionReceipt(reader, {
      hash: options.hash,
      onReplaced: (event) => {
        if (sponsor) {
          // A missed receipt can cause viem to find the original again
          // while looking for replacements. Only that exact call qualifies.
          try {
            if (
              !sameTransaction(sponsor, event.replacedTransaction) ||
              !sameTransaction(sponsor, event.transaction) ||
              event.transactionReceipt.transactionHash !== options.hash
            )
              conflict = true;
            assertBlock({ number: event.transactionReceipt.blockNumber, hash: event.transactionReceipt.blockHash }, event.transaction);
            observe(event.transaction);
          } catch {
            conflict = true;
          }
          return;
        }
        if (event.replacedTransaction.hash !== options.hash || !sameSender(event.replacedTransaction, binding.owner)) {
          conflict = true;
          return;
        }
        replacement = event.transaction;
      }
    });
    if (conflict || (sponsor && !sameSender(receipt, sponsor.from))) throw Error('Conflicting receipt sender');
    if (!sameSender(receipt, binding.owner)) {
      if (!account || proof || replacement || receipt.transactionHash !== options.hash)
        throw Error('Receipt does not match submitting account');
      if (observed) assertBlock({ number: receipt.blockNumber, hash: receipt.blockHash }, observed);
      return account.sponsored(receipt, sponsor);
    }
    const canonical = await included(client, receipt);
    await verifyNetwork(client, binding);
    if (receipt.transactionHash === options.hash) {
      if (replacement) {
        verifyOriginal(replacement, options.hash, { ...binding, proof });
        assertBlock({ number: receipt.blockNumber, hash: receipt.blockHash }, replacement);
        if (replacement.nonce !== canonical.nonce || fingerprint(replacement) !== fingerprint(canonical))
          throw Error('Conflicting original transaction');
      }
      if (observed) assertBlock({ number: receipt.blockNumber, hash: receipt.blockHash }, observed);
      const original = verifyOriginal(canonical, options.hash, { ...binding, proof });
      return verifyMined(canonical, receipt, options, binding.owner, { ...original, height: String(receipt.blockNumber) });
    }
    if (
      !proof ||
      !replacement ||
      observed ||
      replacement.hash !== canonical.hash ||
      replacement.nonce !== canonical.nonce ||
      !sameSender(replacement, binding.owner) ||
      fingerprint(replacement) !== fingerprint(canonical)
    )
      throw Error('Replacement evidence unavailable');
    assertBlock({ number: receipt.blockNumber, hash: receipt.blockHash }, replacement);
    return verifyMined(canonical, receipt, options, binding.owner, proof);
  } finally {
    active = false;
  }
}
