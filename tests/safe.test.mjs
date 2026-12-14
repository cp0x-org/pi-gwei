import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { encodeAbiParameters, encodeEventTopics, parseAbiItem } from 'viem';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const safe = '0x' + '1'.repeat(40);
const contract = '0x' + '2'.repeat(40);
const executor = '0x' + '3'.repeat(40);
const safeHash = '0x' + '4'.repeat(64);
const execution = '0x' + '5'.repeat(64);
const blockHash = '0x' + '6'.repeat(64);
const otherHash = '0x' + '7'.repeat(64);
const feeToken = '0x' + '0'.repeat(40);
const scope = { chainId: 1, owner: safe, operation: 'register:' + contract + ':1' };
const expected = { kind: 'register', target: contract, parent: '1', label: 'alpha', feeToken, price: '5' };
function load(file, stubs = {}) {
  const source = readFileSync(new URL('../src/' + file + '.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  });
  const exports = {};
  new Function('exports', 'require', outputText)(
    exports,
    (k) => stubs[k] ?? (k === './walletIdentity' ? load('utils/walletIdentity') : require(k))
  );
  return exports;
}
const { ReceiptBook, operationKey, unresolved } = load('utils/receipts');
const lookup = load('utils/transactionLookup');
const safeEvidence = load('utils/safeEvidence', { './transactionLookup': lookup });

function log(address, event, args) {
  const parsed = parseAbiItem('event ' + event);
  const topics = encodeEventTopics({ abi: [parsed], eventName: parsed.name, args });
  const fields = parsed.inputs.filter((f) => !f.indexed);
  return {
    address,
    topics,
    data: encodeAbiParameters(
      fields,
      fields.map((f) => args[f.name])
    ),
    transactionHash: execution,
    blockNumber: 9n,
    blockHash,
    removed: false,
    logIndex: 0
  };
}
function sample({ legacy = false, failure = false } = {}) {
  const requests = [];
  const outcome = log(
    safe,
    (failure ? 'ExecutionFailure' : 'ExecutionSuccess') + '(bytes32 ' + (legacy ? '' : 'indexed ') + 'txHash,uint256 payment)',
    { txHash: safeHash, payment: 0n }
  );
  const product = log(
    contract,
    'SubdomainRegistered(uint256 indexed parentId,uint256 indexed subdomainId,address indexed buyer,address to,address feeToken,uint256 price,string label)',
    { parentId: 1n, subdomainId: 22n, buyer: safe, to: safe, feeToken, price: 5n, label: 'alpha' }
  );
  outcome.logIndex = 1;
  const receipt = {
    from: executor,
    to: safe,
    transactionHash: execution,
    status: 'success',
    blockNumber: 9n,
    blockHash,
    logs: failure ? [outcome] : [product, outcome]
  };
  const details = {
    version: '1.0',
    id: safeHash,
    chainId: '0x1',
    status: failure ? 500 : 200,
    receipts: [{ transactionHash: execution, blockNumber: '0x9', blockHash, status: failure ? '0x0' : '0x1' }]
  };
  const transaction = { hash: execution, from: executor, to: safe, nonce: 1, blockHash, blockNumber: 9n, value: 0n, input: '0x' };
  const client = {
    chain: { id: 1 },
    getCode: async () => '0xef0100' + contract.slice(2),
    getChainId: async () => 1,
    request: async ({ method }) => {
      assert.equal(method, 'eth_getCode');
      return '0x6000';
    },
    getTransactionReceipt: async ({ hash }) => {
      assert.equal(hash, execution);
      return receipt;
    },
    getBlock: async () => ({ number: 9n, hash: blockHash, parentHash: otherHash, transactions: [transaction] })
  };
  const provider = {
    request: async ({ method, params }) => {
      requests.push(method);
      if (method === 'eth_accounts') return [safe];
      if (method === 'eth_chainId') return '0x1';
      assert.equal(method, 'wallet_getCallsStatus');
      assert.deepEqual(params, [safeHash]);
      return details;
    }
  };
  const connector = { id: 'safe', type: 'safe', getProvider: async () => provider };
  const hook = () =>
    load('hooks/useReceipt', {
      react: { useCallback: (f) => f, useEffect() {}, useSyncExternalStore: () => undefined },
      wagmi: { usePublicClient: () => client, useAccount: () => ({ address: safe, chainId: 1, connector }) },
      'utils/receipts': { receipts: {}, operationKey, unresolved },
      'utils/transactionLookup': lookup,
      'utils/safeEvidence': safeEvidence
    }).useReceipt(scope);
  return { client, provider, connector, hook, receipt, details, outcome, product, requests, transaction };
}

test('the installed Safe connector translates queue and execution without an RPC sender assumption', async () => {
  const wagmi = createRequire(require.resolve('wagmi/connectors'));
  const deps = createRequire(wagmi.resolve('@wagmi/connectors'));
  const { SafeAppProvider } = deps('@safe-global/safe-apps-provider');
  const { TransactionStatus } = deps('@safe-global/safe-apps-sdk');
  const s = sample();
  let signed = 0;
  let mined = false;
  const sdk = {
    txs: {
      send: async () => {
        signed++;
        return { safeTxHash: safeHash };
      },
      getBySafeTxHash: async (id) => {
        assert.equal(id, safeHash);
        return mined ? { txStatus: TransactionStatus.SUCCESS, txHash: execution } : { txStatus: TransactionStatus.AWAITING_CONFIRMATIONS };
      }
    },
    eth: {
      getTransactionReceipt: async ([hash]) => {
        assert.equal(hash, execution);
        return { ...s.receipt, gasUsed: '0x5208' };
      }
    }
  };
  const provider = new SafeAppProvider({ safeAddress: safe, chainId: 1 }, sdk);
  s.connector.getProvider = async () => provider;
  assert.equal(await s.hook().prepare(), 'safe');
  const storage = { getItem: () => null, setItem: () => {} };
  const book = new ReceiptBook(storage);
  const queued = await book.submit(
    { ...scope, label: 'fixture', summary: 'intent', safe: expected },
    () => provider.request({ method: 'eth_sendTransaction', params: [{ from: safe, to: contract }] }),
    s.hook().wait
  );
  assert.equal(queued.status, 'unknown');
  mined = true;
  const actual = await book.check(operationKey(scope), s.hook().wait);
  assert.equal(actual.status, 'confirmed');
  assert.equal(actual.hash, execution);
  assert.equal(actual.originalHash, safeHash);
  assert.equal(signed, 1);
});

test('bind a queued Safe operation to its verified execution after reload', async () => {
  for (const legacy of [false, true]) {
    const s = sample({ legacy });
    const db = {
      text: '[]',
      getItem() {
        return this.text;
      },
      setItem(_key, value) {
        this.text = value;
      }
    };
    const ready = await s.hook().prepare();
    assert.equal(ready, 'safe');
    let signatures = 0;
    const queued = s.details.receipts;
    s.details.status = 100;
    delete s.details.receipts;
    const first = await new ReceiptBook(db).submit(
      { ...scope, label: 'fixture', summary: 'intent', safe: expected },
      async () => {
        signatures++;
        return safeHash;
      },
      s.hook().wait
    );
    assert.equal(first.status, 'unknown');
    assert.equal(first.hash, safeHash);
    s.details.status = 200;
    s.details.receipts = queued;
    const book = new ReceiptBook(db);
    const row = await book.check(operationKey(scope), s.hook().wait);
    assert.equal(row.status, 'confirmed');
    assert.equal(row.hash, execution);
    assert.equal(row.originalHash, safeHash);
    assert.equal(signatures, 1);
    assert.equal(row.replacement, undefined);
  }
});

test('a successful outer transaction cannot hide Safe failure', async () => {
  const s = sample({ failure: true });
  const row = await new ReceiptBook().submit(
    { ...scope, label: 'fixture', summary: 'intent', safe: expected },
    async () => safeHash,
    s.hook().wait
  );
  assert.equal(row.status, 'reverted');
  assert.equal(row.hash, execution);
});

test('contradictory Safe, product, actor, block and network observations stay unresolved', async () => {
  for (const mutate of [
    (s) => {
      s.connector.id = s.connector.type = 'injected';
    },
    (s) => {
      s.details.id = otherHash;
    },
    (s) => {
      s.details.status = 100;
    },
    (s) => {
      s.details.chainId = '0x2';
    },
    (s) => {
      s.details.receipts[0].transactionHash = otherHash;
    },
    (s) => {
      s.details.receipts[0].blockHash = otherHash;
    },
    (s) => {
      s.outcome.address = executor;
    },
    (s) => {
      s.outcome.topics[1] = otherHash;
    },
    (s) => {
      s.receipt.logs.pop();
    },
    (s) => {
      s.receipt.logs.shift();
    },
    (s) => {
      s.receipt.logs.push(s.product);
    },
    (s) => {
      s.product.address = executor;
    },
    (s) => {
      s.product.topics[1] = otherHash;
    },
    (s) => {
      s.product.data = '0x';
    },
    (s) => {
      s.product.removed = true;
    },
    (s) => {
      s.receipt.status = 'reverted';
    },
    (s) => {
      s.transaction.from = safe;
    },
    (s) => {
      s.client.getChainId = async () => 10;
    },
    (s) => {
      s.provider.request = async () => [executor];
    }
  ]) {
    const s = sample();
    mutate(s);
    const row = await new ReceiptBook().submit(
      { ...scope, label: 'fixture', summary: 'intent', safe: expected },
      async () => safeHash,
      s.hook().wait
    );
    assert.equal(row.status, 'unknown', String(mutate));
    assert.equal(row.hash, safeHash);
  }
});

test('the Safe event cannot verify a different application intent', async () => {
  const s = sample();
  for (const patch of [{ label: 'beta' }, { parent: '2' }, { price: '6' }, { feeToken: contract }]) {
    const row = await new ReceiptBook().submit(
      { ...scope, label: 'fixture', summary: 'intent', safe: { ...expected, ...patch } },
      async () => safeHash,
      s.hook().wait
    );
    assert.equal(row.status, 'unknown');
  }
});

test('wallet support and network checks precede the signature request', async () => {
  const s = sample();
  s.connector.id = s.connector.type = 'injected';
  await assert.rejects(s.hook().prepare());
  s.client.request = async () => '0x';
  assert.equal(await s.hook().prepare(), 'direct');
  s.client.getChainId = async () => 8453;
  await assert.rejects(s.hook().prepare());
});

test('delegation indicators permit direct sends, arbitrary bytecode cannot', async () => {
  const s = sample();
  s.connector.id = s.connector.type = 'injected';
  const marker = '0xef0100' + contract.slice(2);
  s.client.request = async () => marker;
  assert.equal(await s.hook().prepare(), 'delegated');
  for (const code of [marker + '00', marker.slice(0, -2), marker.replace('ef01', 'ef02')]) {
    s.client.request = async () => code;
    await assert.rejects(s.hook().prepare());
  }
});

const submitSafe = (s, book = new ReceiptBook()) =>
  book.submit({ ...scope, label: 'action', summary: 'intent', safe: expected }, async () => safeHash, s.hook().wait);

test('batch executions use only application events for the matching Safe ID', async () => {
  for (const [pattern, status] of [
    ['papo', 'confirmed'],
    ['popa', 'confirmed'],
    ['pao', 'unknown'],
    ['opa', 'unknown'],
    ['popo', 'unknown'],
    ['poo', 'unknown']
  ]) {
    const s = sample();
    const other = log(safe, 'ExecutionSuccess(bytes32 txHash,uint256 payment)', { txHash: otherHash, payment: 0n });
    s.receipt.logs = Array.from(pattern, (key, index) => ({ ...{ p: s.product, o: s.outcome, a: other }[key], logIndex: index }));
    assert.equal((await submitSafe(s)).status, status, pattern);
  }
});

test('a queued operation and a bridge outage have distinct read-only recovery', async (t) => {
  const s = sample();
  const book = new ReceiptBook();
  const key = operationKey(scope);
  const original = s.provider.request;
  const terminal = { ...s.details };
  s.details.status = 100;
  delete s.details.receipts;
  const queued = await submitSafe(s, book);
  assert.equal(queued.status, 'unknown');
  assert.equal(queued.safeQueued, true);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  s.provider.request = async (request) => (request.method === 'wallet_getCallsStatus' ? new Promise(() => {}) : original(request));
  const result = book.check(key, s.hook().wait);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(16000);
  const row = await result;
  assert.equal(row.status, 'unknown');
  assert.ok(!row.safeQueued && !book.isSigning(key));
  assert.equal(row.hash, safeHash);
  s.provider.request = original;
  Object.assign(s.details, terminal);
  assert.equal((await book.check(key, s.hook().wait)).status, 'confirmed');
});

test('cancellation must consume the authenticated nonce with a different on-chain execution', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const fault of [
    'none',
    'still pending',
    'wrong nonce',
    'same operation',
    'wrong block',
    'missing event',
    'different Safe',
    'invalid event',
    'mixed fork',
    'slow history'
  ]) {
    const s = sample();
    const book = new ReceiptBook();
    const zero = '0x' + '0'.repeat(40);
    s.details.status = 400;
    delete s.details.receipts;
    const data = {
      safeAddress: fault === 'different Safe' ? executor : safe,
      txStatus: 'CANCELLED',
      txData: { to: { value: contract }, value: '1', hexData: '0x1234', operation: 0 },
      detailedExecutionInfo: {
        type: 'MULTISIG',
        nonce: 4,
        safeTxGas: '50000',
        baseGas: '10',
        gasPrice: '0',
        gasToken: zero,
        refundReceiver: { value: zero },
        safeTxHash: safeHash
      }
    };
    const sdk = {
      default: class {
        txs = {
          getBySafeTxHash: async (id) => {
            assert.equal(id, safeHash);
            return data;
          }
        };
      }
    };
    const verified = load('utils/safeEvidence', { './transactionLookup': lookup, '@safe-global/safe-apps-sdk': sdk });
    s.client.getBlockNumber = async () => (fault === 'slow history' ? 100_009n : 10n);
    s.client.readContract = async ({ address, functionName, args, blockNumber, blockHash: anchor, requireCanonical }) => {
      assert.equal(address, safe);
      if (functionName === 'nonce') {
        if (fault === 'slow history') t.mock.timers.tick(500);
        if (anchor) {
          assert.equal(requireCanonical, true);
          if (fault === 'mixed fork') return anchor === otherHash ? 5n : 6n;
          return anchor === otherHash ? 4n : 5n;
        }
        return fault === 'still pending' || blockNumber < 9n ? 4n : 5n;
      }
      assert.equal(functionName, 'getTransactionHash');
      assert.deepEqual(args, [contract, 1n, '0x1234', 0, 50000n, 10n, 0n, zero, zero, 4n]);
      return fault === 'wrong nonce' ? otherHash : safeHash;
    };
    const consumed = log(safe, 'ExecutionSuccess(bytes32 indexed txHash,uint256 payment)', {
      txHash: fault === 'same operation' ? safeHash : otherHash,
      payment: 0n
    });
    if (fault === 'wrong block') consumed.blockHash = otherHash;
    if (fault === 'invalid event') consumed.data = '0x';
    s.client.getLogs = async () => (fault === 'missing event' ? [] : [consumed]);
    const row = await book.submit(
      { ...scope, label: 'action', summary: 'intent', safe: expected },
      async () => safeHash,
      (options, binding) => verified.readSafeExecution(s.client, s.connector, binding, options.hash)
    );
    const verifiedCancel = fault === 'none' || fault === 'slow history';
    assert.equal(row.status, verifiedCancel ? 'cancelled' : 'unknown', fault);
    assert.equal(row.originalHash, safeHash);
    assert.equal(row.hash, safeHash);
    if (verifiedCancel) assert.equal((await submitSafe(sample(), book)).status, 'confirmed');
    else await assert.rejects(submitSafe(sample(), book), /pending/);
  }
});

test('a batch requires unique increasing mined log positions', async () => {
  for (const indices of [
    [21, 20, 22],
    [20, 20, 21],
    [20, -1, 21],
    [20, undefined, 22],
    [20, 21, 22]
  ]) {
    const s = sample();
    const previous = log(safe, 'ExecutionSuccess(bytes32 indexed txHash,uint256 payment)', { txHash: otherHash, payment: 0n });
    s.receipt.logs = [previous, s.product, s.outcome].map((row, i) => ({ ...row, logIndex: indices[i] }));
    const status = indices[1] === 21 ? 'confirmed' : 'unknown';
    assert.equal((await submitSafe(s)).status, status, String(indices));
  }
});

test('only conflicting product evidence after the last Safe execution is ambiguous', async () => {
  const s = sample();
  const unrelated = log(contract, 'Transfer(address indexed from,address indexed to,uint256 amount)', {
    from: executor,
    to: safe,
    amount: 100n
  });
  s.receipt.logs.push({ ...unrelated, logIndex: 2 });
  assert.equal((await submitSafe(s)).status, 'confirmed');
  s.receipt.logs.push({ ...s.product, logIndex: 3 });
  assert.equal((await submitSafe(s)).status, 'unknown');
});

test('delegated direct submissions retain sender checks and sponsored sends require the exact application event', async () => {
  for (const fault of [
    'direct',
    'valid',
    'other hash',
    'other chain',
    'wrong sender',
    'other application',
    'missing',
    'duplicate',
    'reorg',
    'mismatch',
    'removed',
    'reverted'
  ]) {
    const s = sample();
    s.connector.id = s.connector.type = 'injected';
    s.client.request = async () => '0xef0100' + contract.slice(2);
    s.client.uid = 'sponsored-' + fault;
    s.client.getTransaction = async () => s.transaction;
    s.receipt.logs = [s.product];
    if (fault === 'direct') {
      s.receipt.from = s.transaction.from = safe;
    }
    if (fault === 'other hash') s.receipt.transactionHash = otherHash;
    if (fault === 'wrong sender') s.transaction.from = contract;
    if (fault === 'other application') s.product.address = executor;
    if (fault === 'missing') s.receipt.logs = [];
    if (fault === 'duplicate') s.receipt.logs.push({ ...s.product, logIndex: 1 });
    if (fault === 'reorg') s.transaction.blockHash = otherHash;
    if (fault === 'mismatch') s.product.data = '0x';
    if (fault === 'removed') s.product.removed = true;
    if (fault === 'reverted') {
      s.receipt.status = 'reverted';
      s.receipt.logs = [];
    }
    const observation = s.hook();
    const mode = await observation.prepare();
    assert.equal(mode, 'delegated');
    if (fault === 'other chain') s.client.getChainId = async () => 8453;
    const book = new ReceiptBook();
    const row = await book.submit(
      { ...scope, delegated: expected, label: 'submit', summary: 'request' },
      async () => execution,
      observation.wait
    );
    assert.equal(row.hash, execution);
    assert.equal(row.status, ['valid', 'direct'].includes(fault) ? 'confirmed' : fault === 'reverted' ? 'reverted' : 'unknown', fault);
    if (fault === 'direct') assert.equal(row.proof.nonce, 1);
    if (fault === 'valid') assert.equal(row.proof, undefined);
  }
});

test('sponsored execution survives delayed inclusion and reads no additional signature', async () => {
  const s = sample();
  s.connector.id = s.connector.type = 'injected';
  s.client.getTransaction = async () => s.transaction;
  const mined = s.client.getTransactionReceipt;
  s.client.getTransactionReceipt = async () => {
    throw Error('not indexed');
  };
  s.receipt.logs = [s.product];
  let sends = 0;
  const db = {
    value: '[]',
    getItem() {
      return this.value;
    },
    setItem(_k, v) {
      this.value = v;
    }
  };
  const first = await new ReceiptBook(db).submit(
    { ...scope, label: 'action', summary: 'action', delegated: expected },
    async () => {
      sends++;
      return execution;
    },
    s.hook().wait
  );
  assert.equal(first.status, 'unknown');
  s.client.getTransactionReceipt = mined;
  const second = await new ReceiptBook(db).check(operationKey(scope), s.hook().wait);
  assert.equal(second.status, 'confirmed');
  assert.equal(sends, 1);
});

for (const submissionMode of ['direct', 'delegated'])
  test('an external nonce increase cannot assign a foreign hash to a ' + submissionMode + ' request', async () => {
    const proof = { nonce: 3, height: '1', fingerprint: safeHash };
    for (const fault of [
      'none',
      'conflicting fork',
      'missing transaction',
      'wrong block',
      'wrong chain',
      'incomplete',
      'nonce not consumed'
    ]) {
      const s = sample();
      s.client.getBlockNumber = async () => 9n;
      s.client.getTransactionCount = async (args) => {
        if (args.blockHash) {
          assert.equal(args.requireCanonical, true);
          if (fault === 'conflicting fork') return 6;
          return args.blockHash === otherHash ? 3 : fault === 'nonce not consumed' ? 3 : 4;
        }
        return args.blockNumber === 9n ? 4 : 3;
      };
      s.client.getBlockTransactionCount = async () => (fault === 'incomplete' ? 2 : 1);
      s.transaction.transactionIndex = 0;
      if (fault === 'wrong block') s.transaction.blockHash = otherHash;
      if (fault === 'wrong chain') s.client.getChainId = async () => 8453;
      if (fault === 'missing transaction')
        s.client.getBlock = async () => ({ number: 9n, hash: blockHash, parentHash: otherHash, transactions: [] });
      const key = operationKey(scope);
      const book = new ReceiptBook();
      await book.submit(
        { ...scope, [submissionMode]: expected, label: 'action', summary: 'request' },
        async () => safeHash,
        async (_, binding) => {
          binding.remember(proof);
          throw Error('unavailable');
        }
      );
      const row = await book.check(key, async (opts, binding) => {
        const recovered = await lookup.recoverByNonce(s.client, opts, binding);
        if (!recovered) throw Error('unknown');
        return recovered;
      });
      assert.equal(row.hash, safeHash);
      assert.equal(row.status, fault === 'none' ? 'invalidated' : 'unknown', fault);
    }
  });

test('the installed client requests canonical hashes for both kinds of nonce', async () => {
  const { createPublicClient, custom } = require('viem');
  const seen = [];
  const client = createPublicClient({
    transport: custom({
      request: async ({ method, params }) => {
        seen.push([method, params[1]]);
        return method === 'eth_call' ? '0x' + '0'.repeat(63) + '5' : '0x5';
      }
    })
  });
  const anchor = { blockHash, requireCanonical: true };
  await client.readContract({
    address: safe,
    abi: [parseAbiItem('function nonce() view returns (uint256)')],
    functionName: 'nonce',
    ...anchor
  });
  await client.getTransactionCount({ address: safe, ...anchor });
  await client.getCode({ address: safe, ...anchor });
  assert.deepEqual(seen, [
    ['eth_call', anchor],
    ['eth_getTransactionCount', anchor],
    ['eth_getCode', anchor]
  ]);
});

test('a gap in a complete receipt cannot hide another Safe execution', async () => {
  const s = sample();
  s.outcome.logIndex = 2;
  assert.equal((await submitSafe(s)).status, 'unknown');
});

test('conflicting product amounts within the interval or after it keep the operation locked', async () => {
  for (const position of ['before', 'after']) {
    const s = sample();
    const competing = log(
      contract,
      'SubdomainRegistered(uint256 indexed parentId,uint256 indexed subdomainId,address indexed buyer,address to,address feeToken,uint256 price,string label)',
      { parentId: 1n, subdomainId: 22n, buyer: safe, to: safe, feeToken, price: 6n, label: 'alpha' }
    );
    s.receipt.logs.splice(position === 'before' ? 1 : 2, 0, competing);
    s.receipt.logs.forEach((row, i) => {
      row.logIndex = i;
    });
    assert.equal((await submitSafe(s)).status, 'unknown', position);
  }
});

test('a delegated revert cannot retain execution logs', async () => {
  const s = sample();
  s.client.getTransaction = async () => s.transaction;
  s.receipt.logs = [s.product];
  s.receipt.status = 'reverted';
  const row = await new ReceiptBook().submit(
    { ...scope, label: 'sample', summary: 'test', delegated: expected },
    async () => execution,
    s.hook().wait
  );
  assert.equal(row.status, 'unknown');
  assert.equal(row.proof, undefined);
});

test('a first sponsored submission needs delegation at the receipt block and a matching product result', async () => {
  for (const fault of ['none', 'no code', 'foreign code', 'unavailable', 'other product', 'late sponsor', 'unseen transaction']) {
    const s = sample();
    s.connector.id = s.connector.type = 'injected';
    s.client.request = async () => '0x';
    const mode = await s.hook().prepare();
    assert.equal(mode, 'direct');
    let readAt;
    s.client.getCode = async (args) => {
      readAt = args;
      if (fault === 'unavailable') throw Error('pruned');
      return fault === 'no code' ? undefined : fault === 'foreign code' ? '0x6000' : '0xef0100' + contract.slice(2);
    };
    let queries = 0;
    s.client.uid = 'initial-' + fault;
    s.client.getTransaction = async () => {
      if ((fault === 'late sponsor' && queries++ === 0) || fault === 'unseen transaction') throw Error('not visible');
      return s.transaction;
    };
    s.client.watchBlockNumber = ({ onBlockNumber }) => {
      queueMicrotask(() => onBlockNumber(9n));
      return () => {};
    };
    let receipts = 0;
    s.client.getTransactionReceipt = async () => {
      if (fault === 'late sponsor' && receipts++ === 0) throw Error('not yet');
      return s.receipt;
    };
    s.receipt.logs = [s.product];
    if (fault === 'other product') s.product.address = executor;
    const row = await new ReceiptBook().submit(
      { ...scope, label: 'sample', summary: 'test', [mode]: expected },
      async () => execution,
      s.hook().wait
    );
    const ok = ['none', 'late sponsor', 'unseen transaction'].includes(fault);
    assert.equal(row.status, ok ? 'confirmed' : 'unknown', fault);
    assert.equal(row.proof, undefined);
    if (ok) assert.deepEqual(readAt, { address: safe, blockHash, requireCanonical: true });
  }
});

test('record a visible direct nonce before another chain or height read', async () => {
  for (const mode of ['direct', 'delegated']) {
    const s = sample();
    const db = {
      value: '[]',
      getItem() {
        return this.value;
      },
      setItem(_key, value) {
        this.value = value;
      }
    };
    s.client.uid = 'offline-' + mode;
    let discovered = false;
    s.client.getChainId = async () => {
      if (discovered) throw Error('lost network');
      return 1;
    };
    s.client.getTransaction = async () => {
      discovered = true;
      return { ...s.transaction, from: safe, nonce: 7, blockNumber: null, blockHash: null };
    };
    s.client.getBlockNumber = async () => {
      throw Error('offline');
    };
    s.receipt.from = safe;
    const row = await new ReceiptBook(db).submit(
      { ...scope, [mode]: expected, label: 'test', summary: mode },
      async () => execution,
      s.hook().wait
    );
    assert.equal(row.status, 'unknown');
    assert.equal(new ReceiptBook(db).latest(operationKey(scope)).proof?.nonce, 7);
  }
});

test('owner receipts have the same log integrity requirements even when they arrive first', async () => {
  for (const fault of ['none', 'removed', 'other block', 'other hash', 'gap', 'missing', 'stale on retry']) {
    const s = sample();
    s.client.uid = 'receipt-first-' + fault;
    s.client.getTransaction = async () => {
      throw Error('not yet visible');
    };
    s.receipt.from = s.transaction.from = safe;
    s.receipt.logs = [s.product];
    if (fault === 'removed') s.product.removed = true;
    if (fault === 'other block') s.product.blockHash = otherHash;
    if (fault === 'other hash') s.product.transactionHash = safeHash;
    if (fault === 'gap') s.receipt.logs.push({ ...s.outcome, logIndex: 2 });
    if (fault === 'missing') delete s.receipt.logs;
    if (fault === 'stale on retry') {
      s.client.getTransaction = async () => s.transaction;
      s.product.removed = true;
    }
    const row = await new ReceiptBook().submit(
      { ...scope, delegated: expected, label: 'test', summary: fault },
      async () => execution,
      s.hook().wait
    );
    assert.equal(row.status, fault === 'none' ? 'confirmed' : 'unknown', fault);
  }
});

test('sponsor rediscovery requires the identical hash, sender and mined block', async () => {
  const { TransactionReceiptNotFoundError, TransactionNotFoundError } = require('viem');
  for (const fault of ['none', 'replacement', 'sender', 'block', 'removed']) {
    const s = sample();
    s.client.uid = 'rediscover-' + fault;
    const tx = { ...s.transaction, blockNumber: null, blockHash: null };
    s.receipt.logs = [s.product];
    let reads = 0,
      receipts = 0;
    s.client.getTransaction = async () => {
      if (reads++ === 0) throw new TransactionNotFoundError({ hash: execution });
      return tx;
    };
    s.client.watchBlockNumber = ({ onBlockNumber }) => {
      queueMicrotask(() => onBlockNumber(9n));
      return () => {};
    };
    s.client.getTransactionReceipt = async ({ hash }) => {
      if (receipts++ < 2) throw new TransactionReceiptNotFoundError({ hash });
      return s.receipt;
    };
    if (fault === 'replacement') {
      s.receipt.transactionHash = s.transaction.hash = s.product.transactionHash = otherHash;
    }
    if (fault === 'sender') s.receipt.from = contract;
    if (fault === 'block') s.transaction.blockHash = otherHash;
    if (fault === 'removed') s.product.removed = true;
    const row = await new ReceiptBook().submit(
      { ...scope, delegated: expected, label: 'test', summary: fault },
      async () => execution,
      s.hook().wait
    );
    assert.equal(row.status, fault === 'none' ? 'confirmed' : 'unknown', fault);
    assert.equal(row.hash, execution);
    assert.equal(row.proof, undefined);
  }
});

test('a transaction from a switched RPC cannot supply a nonce for this network', async () => {
  for (const path of ['first', 'late', 'receipt']) {
    const s = sample();
    s.client.uid = 'wrong-chain-' + path;
    s.receipt.from = s.transaction.from = safe;
    s.transaction.chainId = 8453;
    let called = 0;
    s.client.getTransaction = async () => {
      if (path === 'receipt' || (path === 'late' && called++ === 0)) throw Error('missing');
      return s.transaction;
    };
    let receipts = 0;
    s.client.getTransactionReceipt = async () => {
      if (path === 'late' && receipts++ === 0) throw Error('not yet');
      return s.receipt;
    };
    s.client.watchBlockNumber = ({ onBlockNumber }) => {
      queueMicrotask(() => onBlockNumber(9n));
      return () => {};
    };
    const book = new ReceiptBook();
    const row = await book.submit({ ...scope, direct: expected, label: path, summary: path }, async () => execution, s.hook().wait);
    assert.equal(row.proof, undefined, path);
    assert.equal(row.status, 'unknown', path);
  }
});

test('a receipt-first original survives a removed event and can prove a later speed-up', async () => {
  const s = sample();
  s.client.uid = 'keep-receipt-proof';
  s.receipt.from = s.transaction.from = safe;
  s.client.getTransaction = async () => {
    throw Error('not present');
  };
  s.product.removed = true;
  let value = '[]';
  const db = {
    getItem: () => value,
    setItem: (_, next) => {
      value = next;
    }
  };
  const first = await new ReceiptBook(db).submit(
    { ...scope, direct: expected, label: 'test', summary: 'read' },
    async () => execution,
    s.hook().wait
  );
  assert.equal(first.status, 'unknown');
  const book = new ReceiptBook(db);
  assert.equal(book.latest(operationKey(scope)).proof?.nonce, 1);
  s.client.getBlockNumber = async () => 10n;
  s.client.getTransactionCount = async ({ blockNumber }) => (blockNumber < 10n ? 1 : 2);
  s.client.getBlock = async () => ({
    number: 10n,
    hash: safeHash,
    transactions: [{ ...s.transaction, blockNumber: 10n, blockHash: safeHash, hash: otherHash }]
  });
  s.client.getTransactionReceipt = async () => ({
    ...s.receipt,
    blockNumber: 10n,
    blockHash: safeHash,
    transactionHash: otherHash,
    logs: []
  });
  const recovered = await book.check(operationKey(scope), s.hook().wait);
  assert.equal(recovered.status, 'confirmed');
  assert.equal(recovered.hash, otherHash);
});

for (const actor of ['safe', 'owner', 'sponsor']) {
  test('transaction indices agree across the ' + actor + ' receipt, block and logs', async () => {
    for (const fault of ['event', 'receipt', 'transaction', 'chain', 'none']) {
      const s = sample();
      s.transaction.transactionIndex = fault === 'transaction' ? 1 : 0;
      s.receipt.transactionIndex = fault === 'receipt' ? 2 : 0;
      s.product.transactionIndex = fault === 'event' ? 3 : 0;
      s.outcome.transactionIndex = 0;
      s.transaction.chainId = fault === 'chain' ? 137 : 1;
      s.client.uid = actor + '-' + fault;
      if (actor === 'owner') s.receipt.from = s.transaction.from = safe;
      s.client.getTransaction = async () => s.transaction;
      if (actor !== 'safe') s.receipt.logs = [s.product];
      const row =
        actor === 'safe'
          ? await submitSafe(s)
          : await new ReceiptBook().submit(
              { ...scope, delegated: expected, label: 'test', summary: actor },
              async () => execution,
              s.hook().wait
            );
      assert.equal(row.status, fault === 'none' ? 'confirmed' : 'unknown', fault);
    }
  });
}
test('hexadecimal case does not change a sponsored transaction identity', async () => {
  const s = sample();
  const id = '0x' + 'a'.repeat(64);
  s.receipt.transactionHash = s.transaction.hash = s.product.transactionHash = id;
  s.receipt.logs = [s.product];
  s.client.getTransaction = async () => ({ ...s.transaction, hash: '0x' + 'A'.repeat(64) });
  s.client.getTransactionReceipt = async () => s.receipt;
  const row = await new ReceiptBook().submit(
    { ...scope, delegated: expected, label: 'test', summary: 'case' },
    async () => id,
    s.hook().wait
  );
  assert.equal(row.status, 'confirmed');
  assert.equal(row.proof, undefined);
});
test('the installed Coinbase SDK distinguishes a counterfactual wallet from its direct signer', async () => {
  const { pathToFileURL } = await import('node:url');
  const deps = createRequire(createRequire(require.resolve('wagmi/connectors')).resolve('@wagmi/connectors'));
  const sdk = pathToFileURL(deps.resolve('@coinbase/wallet-sdk'));
  const { SCWSigner } = await import(new URL('./sign/scw/SCWSigner.js', sdk));
  const { WalletLinkSigner } = await import(new URL('./sign/walletlink/WalletLinkSigner.js', sdk));
  const check = async (signer) => {
    const provider = { isCoinbaseWallet: true, signer };
    const connector = { id: 'coinbaseWalletSDK', type: 'coinbaseWallet', getProvider: async () => provider };
    const client = { getChainId: async () => 1, request: async () => '0x' };
    return safeEvidence.submissionMode(client, { chainId: 1, owner: safe }, connector);
  };
  assert.equal(await check(Object.create(WalletLinkSigner.prototype)), 'direct');
  await assert.rejects(check(Object.create(SCWSigner.prototype)));
});

test('late direct evidence survives a timed-out lookup without overwriting a later decision', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const outcome of ['pending', 'settled', 'wrong chain', 'sponsor', 'retry']) {
    const s = sample();
    s.client.uid = 'late-' + outcome;
    const book = new ReceiptBook();
    const key = operationKey(scope);
    let finish,
      started = false;
    s.client.getTransaction = () => {
      started = true;
      return new Promise((done) => {
        finish = done;
      });
    };
    s.client.getBlock = async () => {
      throw Error('block unavailable');
    };
    s.receipt.from = safe;
    const task = book.submit({ ...scope, direct: expected, label: 'test', summary: 'direct' }, async () => execution, s.hook().wait);
    await new Promise((done) => setImmediate(done));
    assert.equal(started, true);
    t.mock.timers.tick(16000);
    assert.equal((await task).status, 'unknown');
    let release, attempt;
    if (outcome === 'settled') await book.check(key, async () => ({ transactionHash: execution, status: 'success' }));
    if (outcome === 'retry') {
      attempt = book.check(
        key,
        () =>
          new Promise((_, reject) => {
            release = () => reject(Error('unavailable'));
          })
      );
      await new Promise((done) => setImmediate(done));
    }
    finish({
      ...s.transaction,
      chainId: outcome === 'wrong chain' ? 8453 : 1,
      from: outcome === 'sponsor' ? executor : safe,
      blockNumber: null,
      blockHash: null,
      nonce: 7
    });
    await new Promise((done) => setImmediate(done));
    if (release) {
      release();
      await attempt;
    }
    const current = book.latest(key);
    assert.equal(current.status, outcome === 'settled' ? 'confirmed' : 'unknown', outcome);
    assert.equal(current.proof?.nonce, ['pending', 'retry'].includes(outcome) ? 7 : undefined, outcome);
  }
});
