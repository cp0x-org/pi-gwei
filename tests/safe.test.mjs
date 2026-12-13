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
  new Function('exports', 'require', outputText)(exports, (k) => stubs[k] ?? require(k));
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
    removed: false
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
    getChainId: async () => 1,
    request: async ({ method }) => {
      assert.equal(method, 'eth_getCode');
      return '0x6000';
    },
    getTransactionReceipt: async ({ hash }) => {
      assert.equal(hash, execution);
      return receipt;
    },
    getBlock: async () => ({ number: 9n, hash: blockHash, transactions: [transaction] })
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
  assert.equal(await s.hook().prepare(), 'direct');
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
    s.receipt.logs = Array.from(pattern, (key) => ({ p: s.product, o: s.outcome, a: other })[key]);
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

test('cancellation must consume the authenticated nonce with a different on-chain execution', async () => {
  for (const fault of [
    'none',
    'still pending',
    'wrong nonce',
    'same operation',
    'wrong block',
    'missing event',
    'different Safe',
    'invalid event'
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
    s.client.getBlockNumber = async () => 10n;
    s.client.readContract = async ({ address, functionName, args, blockNumber }) => {
      assert.equal(address, safe);
      if (functionName === 'nonce') return fault === 'still pending' || blockNumber < 9n ? 4n : 5n;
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
    assert.equal(row.status, fault === 'none' ? 'cancelled' : 'unknown', fault);
    assert.equal(row.originalHash, safeHash);
    assert.equal(row.hash, safeHash);
    if (fault === 'none') assert.equal((await submitSafe(sample(), book)).status, 'confirmed');
    else await assert.rejects(submitSafe(sample(), book), /pending/);
  }
});
