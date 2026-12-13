import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import ts from 'typescript';

const source = readFileSync(new URL('../src/utils/receipts.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
});
const { ReceiptBook, operationKey, unresolved } = await import('data:text/javascript,' + encodeURIComponent(outputText));
const owner = '0x' + 'a'.repeat(40);
const first = '0x' + '1'.repeat(64);
const second = '0x' + '2'.repeat(64);
const intent = { owner, chainId: 1, operation: 'primary', label: 'Test action', summary: 'Action 10' };
const key = operationKey(intent);
const storage = () => {
  const records = new Map();
  return { getItem: (name) => records.get(name) ?? null, setItem: (name, v) => records.set(name, v) };
};
const success = async ({ hash }) => ({ status: 'success', transactionHash: hash });
const submit = (book, write, wait) => book.submit(intent, write, wait);
const offline = async () => {
  throw new Error('RPC disconnected');
};

test('a wallet rejection leaves no receipt and unlocks the form', async () => {
  const book = new ReceiptBook(storage());
  await assert.rejects(
    submit(
      book,
      async () => {
        throw new Error('declined');
      },
      success
    ),
    /declined/
  );
  assert.equal(book.latest(key), undefined);
  assert.equal((await submit(book, async () => first, success)).status, 'confirmed');
});

test('save immediately, distinguish owners, hold the lock and observe once after a reload', async () => {
  const db = storage();
  const book = new ReceiptBook(db);
  let submitted = 0;
  const sign = async () => {
    submitted++;
    return first;
  };
  let saved;
  const pending = submit(book, sign, async () => {
    saved = new ReceiptBook(db).latest(key);
    return offline();
  });
  await assert.rejects(submit(book, sign, success));
  const result = await pending;
  assert.equal(saved.hash, first);
  assert.equal(saved.originalHash, first);
  assert.equal(saved.summary, intent.summary);
  assert.equal(result.status, 'unknown');
  assert.ok(unresolved(result));
  const restored = new ReceiptBook(db);
  for (const change of [{ chainId: 8453 }, { owner: '0x' + 'b'.repeat(40) }, { operation: 'other' }]) {
    assert.equal(restored.latest(operationKey({ ...intent, ...change })), undefined);
  }
  await assert.rejects(submit(restored, sign, success));
  let reads = 0;
  const wait = async (params) => {
    reads++;
    assert.equal(params.hash, first);
    return success(params);
  };
  await Promise.all([restored.check(key, wait), restored.check(key, wait)]);
  assert.equal(reads, 1);
  assert.equal(submitted, 1);
  assert.equal(restored.history(key).length, 1);
  assert.equal(new ReceiptBook(db).latest(key).status, 'confirmed');
});

test('the next draft cannot overwrite an unresolved transaction', async () => {
  const book = new ReceiptBook(storage());
  await submit(book, async () => first, offline);
  const b = { ...intent, chainId: 8453, summary: 'Other draft' };
  await book.submit(b, async () => second, success);
  assert.equal(book.latest(operationKey(b)).hash, second);
  assert.ok(unresolved(book.latest(key)));
  await book.check(key, async () => ({ status: 'reverted', transactionHash: first }));
  assert.equal(book.latest(key).status, 'reverted');
  assert.equal(book.latest(operationKey(b)).status, 'confirmed');
});

for (const [reason, expected] of [
  ['repriced', 'confirmed'],
  ['replaced', 'replaced'],
  ['cancelled', 'cancelled']
]) {
  test('record replacement without resubmission: ' + reason, async () => {
    const db = storage();
    const book = new ReceiptBook(db);
    const result = await submit(
      book,
      async () => first,
      async ({ onReplaced }) => {
        const receipt = { transactionHash: second, status: 'success' };
        onReplaced({ reason, transaction: { hash: second }, replacedTransaction: { hash: first }, transactionReceipt: receipt });
        return receipt;
      }
    );
    assert.equal(result.status, expected);
    const [row] = new ReceiptBook(db).history(key);
    assert.equal(row.originalHash, first);
    assert.equal(row.hash, second);
    assert.equal(row.status, expected);
  });
}

test('replacement receipt must match the replacement transaction itself', async () => {
  const book = new ReceiptBook(storage());
  const result = await submit(
    book,
    async () => first,
    async ({ onReplaced }) => {
      const receipt = { transactionHash: '0x' + '3'.repeat(64), status: 'success' };
      onReplaced({ reason: 'repriced', transaction: { hash: second }, replacedTransaction: { hash: first }, transactionReceipt: receipt });
      return receipt;
    }
  );
  assert.equal(result.status, 'unknown');
  assert.equal(result.hash, first);
});

test('a signing reservation is visible before a hash and released on refusal', async () => {
  const book = new ReceiptBook(storage());
  let reject;
  const working = submit(
    book,
    () =>
      new Promise((_, no) => {
        reject = no;
      }),
    success
  );
  const claimed = book.isSigning?.(key);
  reject(new Error('declined'));
  await assert.rejects(working);
  assert.equal(claimed, true);
  assert.equal(book.isSigning(key), false);
});

test('recover a mined replacement from verified sender and nonce after losing the original hash', async () => {
  const lookup = readLookup();
  const db = storage();
  const book = new ReceiptBook(db);
  const otherAddress = '0x' + 'c'.repeat(40);
  const tx = { hash: first, nonce: 17, from: owner, to: otherAddress, input: '0xaabb', value: 23n, blockNumber: null };
  const mined = { ...tx, hash: second, blockNumber: 109n, blockHash: '0x' + 'b'.repeat(64) };
  const client = {
    getChainId: async () => 1,
    getTransaction: async () => tx,
    getBlockNumber: async () => 100n,
    getTransactionCount: async ({ blockNumber }) => (blockNumber < 109n ? 17 : 18),
    getBlock: async ({ blockNumber }) => ({
      number: blockNumber,
      hash: '0x' + 'b'.repeat(64),
      transactions: blockNumber === 109n ? [mined] : []
    }),
    getTransactionReceipt: async ({ hash }) => ({
      logs: [],
      transactionHash: hash,
      blockHash: '0x' + 'b'.repeat(64),
      blockNumber: 109n,
      from: owner,
      status: 'success'
    })
  };
  const wait = async (options, binding) => {
    const receipt = await lookup(client, options, binding);
    return receipt ?? offline();
  };
  const initial = await submit(book, async () => first, wait);
  assert.equal(initial.status, 'unknown');
  assert.equal(initial.proof.nonce, 17);
  assert.equal(JSON.stringify(initial).includes('0xaabb'), false);
  client.getTransaction = offline;
  client.getBlockNumber = async () => 128n;
  const result = await new ReceiptBook(db).check(key, wait);
  assert.equal(result.status, 'confirmed');
  assert.equal(result.hash, second);
  assert.equal(result.originalHash, first);
});

// Run the actual hook's Wait adapter through viem's receipt observer. No provider or wallet.
function hookWait(client) {
  const require = createRequire(import.meta.url);
  const load = (file, deps) => {
    const code = readFileSync(new URL('../src/' + file + '.ts', import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    });
    const exports = {};
    new Function('exports', 'require', outputText)(exports, (name) => deps[name] ?? require(name));
    return exports;
  };
  const lookup = load('utils/transactionLookup', {});
  return load('hooks/useReceipt', {
    wagmi: { usePublicClient: () => client, useAccount: () => ({ address: owner, chainId: 1 }) },
    'utils/safeEvidence': load('utils/safeEvidence', { './transactionLookup': lookup }),
    react: { useCallback: (f) => f, useEffect() {}, useSyncExternalStore: () => undefined },
    'utils/receipts': { receipts: {}, operationKey, unresolved },
    'utils/transactionLookup': lookup
  }).useReceipt(intent).wait;
}

function observer(sender, { delayed = false, failAfterRead = false } = {}) {
  const { TransactionReceiptNotFoundError, TransactionNotFoundError } = createRequire(import.meta.url)('viem');
  const { waitForTransactionReceipt } = createRequire(import.meta.url)('viem/actions');
  const blockHash = '0x' + 'f'.repeat(64);
  const tx = { hash: first, nonce: 7, from: sender, to: owner, input: '0x1234', value: 1n, blockNumber: null };
  const mined = { ...tx, hash: second, blockNumber: 99n, blockHash };
  let reads = 0;
  const client = {
    uid: 'receipt-' + sender + String(delayed) + String(failAfterRead),
    chain: { id: 1 },
    getChainId: async () => 1,
    getBlockNumber: async () => 99n,
    getBlock: async () => ({ number: 99n, hash: blockHash, transactions: [mined] }),
    getTransaction: async () => {
      if (++reads === 1 && delayed) throw new TransactionNotFoundError({ hash: first });
      return tx;
    },
    getTransactionReceipt: async ({ hash }) => {
      if (failAfterRead && reads >= 2) throw Error('lost RPC after propagation');
      if (hash === first) throw new TransactionReceiptNotFoundError({ hash });
      return { logs: [], from: sender, blockNumber: 99n, transactionHash: hash, blockHash, status: 'success' };
    },
    watchBlockNumber: ({ onBlockNumber }) => {
      queueMicrotask(() => onBlockNumber(99n));
      return () => {};
    },
    waitForTransactionReceipt: (params) => waitForTransactionReceipt(client, { ...params, timeout: 3000 })
  };
  return { client, mined };
}

test('an unrelated sender cannot release the original lock through the viem fallback', { timeout: 6000 }, async () => {
  const db = storage();
  const { client } = observer('0x' + 'b'.repeat(40));
  const result = await submit(new ReceiptBook(db), async () => first, hookWait(client));
  assert.equal(result.status, 'unknown');
  assert.equal(result.hash, first);
  assert.equal(new ReceiptBook(db).latest(key).proof, undefined);
});

test('a delayed original that becomes visible inside viem is saved before an outage', { timeout: 6000 }, async () => {
  const db = storage();
  const { client } = observer(owner, { delayed: true, failAfterRead: true });
  const result = await submit(new ReceiptBook(db), async () => first, hookWait(client));
  assert.equal(result.status, 'unknown');
  const restored = new ReceiptBook(db);
  assert.equal(restored.latest(key).proof?.nonce, 7);
  assert.equal(restored.latest(key).proof.height, '99');
  client.getTransaction = offline;
  client.getTransactionCount = async ({ blockNumber }) => (blockNumber < 99n ? 7 : 8);
  client.getTransactionReceipt = async ({ hash }) => ({
    logs: [],
    transactionHash: hash,
    blockNumber: 99n,
    blockHash: '0x' + 'f'.repeat(64),
    status: 'success',
    from: owner
  });
  const final = await restored.check(key, hookWait(client));
  assert.equal(final.status, 'confirmed');
  assert.equal(final.hash, second);
});

test('classify a matched sender and nonce by destination, input and value', { timeout: 6000 }, async () => {
  for (const [changes, status] of [
    [{}, 'confirmed'],
    [{ value: 2n }, 'replaced'],
    [{ input: '0x', value: 0n }, 'cancelled']
  ]) {
    const { client, mined } = observer(owner);
    Object.assign(mined, changes);
    const result = await submit(new ReceiptBook(storage()), async () => first, hookWait(client));
    assert.equal(result.status, status);
    assert.equal(result.hash, second);
  }
});

test('an original hash in a replacement receipt is a conflict, never a confirmation', { timeout: 6000 }, async () => {
  const { client, mined } = observer(owner);
  Object.assign(mined, { value: 0n, input: '0x' });
  const read = client.getTransactionReceipt;
  client.getTransactionReceipt = async (args) => ({ ...(await read(args)), transactionHash: first });
  const result = await submit(new ReceiptBook(storage()), async () => first, hookWait(client));
  assert.equal(result.status, 'unknown');
  assert.equal(result.hash, first);
});

test('a malformed cancellation can be verified later from the original binding', { timeout: 6000 }, async () => {
  const { client, mined } = observer(owner);
  Object.assign(mined, { value: 0n, input: '0x' });
  const db = storage();
  const read = client.getTransactionReceipt;
  client.getTransactionReceipt = async (args) => ({ ...(await read(args)), status: undefined });
  const uncertain = await submit(new ReceiptBook(db), async () => first, hookWait(client));
  assert.equal(uncertain.status, 'unknown');
  const restored = new ReceiptBook(db);
  client.getTransaction = offline;
  client.getTransactionReceipt = read;
  client.getTransactionCount = async ({ blockNumber }) => (blockNumber < 99n ? 7 : 8);
  const result = await restored.check(key, hookWait(client));
  assert.equal(result.status, 'cancelled');
  assert.equal(result.hash, second);
  assert.equal(uncertain.hash, first);
});

test('the original nonce survives a reload before the height read completes', { timeout: 6000 }, async () => {
  for (const delayed of [false, true]) {
    const { client } = observer(owner, { delayed });
    const db = storage();
    let release, started;
    const entered = new Promise((r) => {
      started = r;
    });
    const blocked = new Promise((r) => {
      release = r;
    });
    client.getBlockNumber = async () => {
      started();
      await blocked;
      return 99n;
    };
    const task = submit(new ReceiptBook(db), async () => first, hookWait(client));
    await entered;
    const prior = new ReceiptBook(db).latest(key);
    release();
    const result = await task;
    assert.equal(prior.proof?.nonce, 7);
    assert.equal(prior.proof?.height, '0');
    assert.equal(result.proof.height, '99');
    assert.equal(result.proof.fingerprint, prior.proof.fingerprint);
  }
});

function readLookup() {
  const code = readFileSync(new URL('../src/utils/transactionLookup.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const exports = {};
  new Function('exports', 'require', outputText)(exports, createRequire(import.meta.url));
  return exports.recoverByNonce;
}

test('an unrelated or inconclusive receipt does not certify success', async () => {
  for (const receipt of [{ status: 'success', transactionHash: second }, { status: 'pending', transactionHash: first }, {}]) {
    const book = new ReceiptBook(storage());
    const result = await submit(
      book,
      async () => first,
      async () => receipt
    );
    assert.equal(result.status, 'unknown');
  }
});

test('a storage error cannot be confused with a failed on-chain transaction', async () => {
  const book = new ReceiptBook({
    getItem() {
      return null;
    },
    setItem() {
      throw new Error('full');
    }
  });
  const value = await submit(book, async () => first, offline);
  assert.equal(value.volatile, true);
  assert.equal(book.latest(key).hash, first);
  assert.equal((await book.check(key, success)).status, 'confirmed');
});

test('a new observation clears the in-memory storage warning once the journal is durable', async () => {
  const db = storage();
  const write = db.setItem;
  let failing = true;
  db.setItem = (k, v) => {
    if (failing) throw Error('unavailable');
    write(k, v);
  };
  const book = new ReceiptBook(db);
  const uncertain = await submit(book, async () => first, offline);
  assert.equal(uncertain.volatile, true);
  failing = false;
  const confirmed = await book.check(key, success);
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(!!confirmed.volatile, false);
  assert.equal(!!new ReceiptBook(db).latest(key).volatile, false);
});

test('a receipt needs the original transaction in its canonical block', { timeout: 6000 }, async () => {
  for (const fault of ['none', 'missing', 'wrong hash', 'wrong height', 'wrong block', 'missing transaction', 'rpc network']) {
    const { client, mined } = observer(owner);
    const blockHash = mined.blockHash;
    const original = { ...mined, hash: first };
    client.getTransaction = async () => original;
    client.getChainId = async () => (fault === 'rpc network' ? 8453 : 1);
    client.getBlock = async () => ({
      number: 99n,
      hash: fault === 'wrong block' ? second : blockHash,
      transactions: fault === 'missing transaction' ? [] : [original]
    });
    client.getTransactionReceipt = async () => ({
      logs: [],
      from: owner,
      transactionHash: first,
      status: 'success',
      blockNumber: fault === 'missing' ? null : fault === 'wrong height' ? 100n : 99n,
      blockHash: fault === 'missing' ? null : fault === 'wrong hash' ? second : blockHash
    });
    const row = await submit(new ReceiptBook(storage()), async () => first, hookWait(client));
    assert.equal(row.status, fault === 'none' ? 'confirmed' : 'unknown', fault);
  }
});

test('a replacement must agree with the containing block, even through the fallback', { timeout: 6000 }, async () => {
  const { client, mined } = observer(owner);
  client.getBlock = async () => ({ number: 99n, hash: second, transactions: [mined] });
  const row = await submit(new ReceiptBook(storage()), async () => first, hookWait(client));
  assert.equal(row.status, 'unknown');
  assert.equal(row.hash, first);
});

test('discover recent replacements even if the original height was unavailable', async () => {
  const lookup = readLookup();
  for (const start of [0n, 10n, 1099n]) {
    const { client, mined } = observer(owner);
    client.getBlockNumber = async () => start;
    const db = storage();
    const wait = async (options, binding) => (await lookup(client, options, binding)) ?? offline();
    const row = await submit(new ReceiptBook(db), async () => first, wait);
    assert.equal(row.status, 'unknown');
    client.getBlockNumber = async () => 1100n;
    client.getTransaction = offline;
    const probes = [];
    client.getTransactionCount = async ({ blockNumber }) => {
      probes.push(blockNumber);
      if (blockNumber < 1000n) throw Error('pruned');
      return blockNumber < 1098n ? 7 : 8;
    };
    mined.blockNumber = 1098n;
    client.getBlock = async ({ blockNumber }) => ({
      number: blockNumber,
      hash: mined.blockHash,
      transactions: blockNumber === 1098n ? [mined] : []
    });
    client.getTransactionReceipt = async () => ({
      logs: [],
      from: owner,
      transactionHash: second,
      status: 'success',
      blockNumber: 1098n,
      blockHash: mined.blockHash
    });
    const done = await new ReceiptBook(db).check(key, wait);
    assert.equal(done.status, 'confirmed');
    assert.equal(done.hash, second);
    assert.ok(probes.every((n) => n >= 1000n));
    client.getChainId = async () => 8453;
    const otherBook = new ReceiptBook(storage());
    await submit(
      otherBook,
      async () => first,
      async (_, binding) => {
        binding.remember(row.proof);
        throw Error('offline');
      }
    );
    assert.equal((await otherBook.check(key, wait)).status, 'unknown');
  }
});

test('a delayed original receipt can be rediscovered by sender and nonce', { timeout: 6000 }, async () => {
  for (const corrupt of [false, true]) {
    const { client, mined } = observer(owner);
    mined.hash = first;
    client.uid += String(corrupt);
    client.getTransaction = async () => ({ ...mined, input: corrupt ? '0xbeef' : mined.input });
    let reads = 0;
    const missing = client.getTransactionReceipt;
    client.getTransactionReceipt = async ({ hash }) => {
      if (++reads < 3) return missing({ hash });
      return {
        logs: [],
        from: owner,
        transactionHash: first,
        blockHash: mined.blockHash,
        blockNumber: mined.blockNumber,
        status: 'success'
      };
    };
    const row = await submit(new ReceiptBook(storage()), async () => first, hookWait(client));
    assert.equal(reads, 3);
    assert.equal(row.status, corrupt ? 'unknown' : 'confirmed');
    assert.equal(row.replacement, undefined);
  }
});

test('the nonce search recovers across a pruned exponential probe', async () => {
  const lookup = readLookup();
  for (const height of [1001n, 1029n, 0n, 1088n]) {
    const { client, mined } = observer(owner);
    const wait = async (options, binding) => (await lookup(client, options, binding)) ?? offline();
    const db = storage();
    client.getBlockNumber = async () => height;
    await submit(new ReceiptBook(db), async () => first, wait);
    const at = height === 1029n ? 1030n : 1005n;
    client.getBlockNumber = async () => 1100n;
    client.getTransaction = offline;
    client.getTransactionCount = async ({ blockNumber }) => {
      if (blockNumber < 1000n) throw Error('pruned');
      return blockNumber < at ? 7 : 8;
    };
    mined.blockNumber = at;
    client.getBlock = async ({ blockNumber }) => ({
      number: blockNumber,
      hash: mined.blockHash,
      transactions: blockNumber === at ? [mined] : []
    });
    client.getTransactionReceipt = async () => ({
      logs: [],
      from: owner,
      transactionHash: second,
      blockNumber: at,
      blockHash: mined.blockHash,
      status: 'success'
    });
    const row = await new ReceiptBook(db).check(key, wait);
    assert.equal(row.status, 'confirmed');
    assert.equal(row.hash, second);
  }
});

test('a late original retains the wallet nonce through delegation, replacement and reload', { timeout: 6000 }, async () => {
  const claim = { kind: 'register', target: owner, parent: '1', label: 'demo', feeToken: owner, price: '1' };
  for (const kind of ['delegated', 'direct']) {
    const db = storage();
    const { client } = observer(owner, { delayed: true, failAfterRead: true });
    const book = new ReceiptBook(db);
    const row = await book.submit({ ...intent, [kind]: claim }, async () => first, hookWait(client));
    assert.equal(row.status, 'unknown');
    const again = new ReceiptBook(db);
    assert.equal(again.latest(key).proof?.nonce, 7, kind);
    assert.deepEqual(again.latest(key)[kind], claim);
    client.getTransaction = offline;
    client.getTransactionCount = async ({ blockNumber }) => (blockNumber < 99n ? 7 : 8);
    client.getTransactionReceipt = async ({ hash }) => ({
      logs: [],
      transactionHash: hash,
      blockNumber: 99n,
      blockHash: '0x' + 'f'.repeat(64),
      from: owner,
      status: 'success'
    });
    const final = await again.check(key, hookWait(client));
    assert.equal(final.status, 'confirmed');
    assert.equal(final.hash, second);
    assert.equal(final.originalHash, first);
    assert.equal(final.replacement, 'repriced');
  }
});
