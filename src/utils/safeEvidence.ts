import { decodeEventLog, parseAbiItem, toEventSelector, type Address, type Hash, type PublicClient, type TransactionReceipt } from 'viem';
import type { Lookup, Scope } from './receipts';
import { included, nonceBlock } from './transactionLookup';

export type SafeIntent = { kind: 'register'; target: Address; parent: string; label: string; feeToken: Address; price: string };

type Connector = { id: string; type: string; getProvider: () => Promise<unknown> };
type Provider = { request: (request: { method: string; params?: unknown[] }) => Promise<unknown> };
type Wallet = Pick<Scope, 'chainId' | 'owner'>;
const equal = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
const hash = (value: unknown): value is Hash => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value) && !/^0x0+$/.test(value);
const onChain = (value: unknown, chain: number) =>
  typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value) && BigInt(value) === BigInt(chain);

async function connectedSafe(connector: Connector | undefined, scope: Wallet) {
  if (connector?.id !== 'safe' || connector.type !== 'safe') throw Error('Reconnect the original Safe to check this operation.');
  const provider = (await connector.getProvider()) as Provider;
  const [accounts, chain] = await Promise.all([provider.request({ method: 'eth_accounts' }), provider.request({ method: 'eth_chainId' })]);
  if (!onChain(chain, scope.chainId) || !Array.isArray(accounts) || accounts.length !== 1 || !equal(accounts[0], scope.owner))
    throw Error('Connected Safe or network changed.');
  return provider;
}

// Bound wallet reads only. A signature request must never be retried by a timer.
async function readWithTimeout<T>(read: () => Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error('Safe status unavailable.')), 15_000);
    });
    return await Promise.race([read(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function submissionMode(client: PublicClient, scope: Wallet, connector?: Connector) {
  if ((await client.getChainId()) !== scope.chainId) throw Error('RPC network mismatch.');
  const code = await client.request({ method: 'eth_getCode', params: [scope.owner, 'latest'] });
  if (typeof code !== 'string' || !/^0x(?:[0-9a-f]{2})*$/i.test(code)) throw Error('Cannot verify the connected account.');
  if (connector?.id === 'safe' || connector?.type === 'safe') {
    await readWithTimeout(() => connectedSafe(connector, scope));
    if (code === '0x') throw Error('Safe is not deployed on this network.');
    return 'safe' as const;
  }
  if (code !== '0x' && !/^0xef0100[0-9a-f]{40}$/i.test(code))
    throw Error('This contract wallet is not supported. Connect through Safe or use a direct account.');
  return 'direct' as const;
}

const success = toEventSelector('ExecutionSuccess(bytes32,uint256)');
const failure = toEventSelector('ExecutionFailure(bytes32,uint256)');

type EventRow = Pick<TransactionReceipt['logs'][number], 'address' | 'topics' | 'data'>;

function safeEvent(row: EventRow, owner: Address) {
  if (!equal(row.address, owner) || (row.topics[0] !== success && row.topics[0] !== failure)) return;
  // Safe 1.3 kept the hash in data. The later event indexes it.
  const id =
    row.topics.length === 2 && row.data.length === 66
      ? row.topics[1]
      : row.topics.length === 1 && row.data.length === 130
        ? row.data.slice(0, 66)
        : undefined;
  if (!hash(id) || !/^0x[0-9a-f]+$/i.test(row.data)) throw Error('Invalid Safe event.');
  return { id, ok: row.topics[0] === success };
}

function executionStatus(receipt: TransactionReceipt, owner: Address, id: Hash, target: Address) {
  let start = 0;
  let match: { ok: boolean; logs: TransactionReceipt['logs'] } | undefined;
  for (const [index, row] of receipt.logs.entries()) {
    const event = safeEvent(row, owner);
    if (!event) continue;
    if (equal(event.id, id)) {
      if (match) throw Error('Ambiguous Safe execution.');
      match = { ok: event.ok, logs: receipt.logs.slice(start, index) };
    }
    start = index + 1;
  }
  if (!match || receipt.logs.slice(start).some((row) => equal(row.address, target))) throw Error('Missing or ambiguous Safe execution.');
  return match;
}

// Only the connected Safe frame can supply the cancelled request. Check its
// nonce against the operation hash, then independently prove consumption.
const safeAbi = [
  parseAbiItem('function nonce() view returns (uint256)'),
  parseAbiItem(
    'function getTransactionHash(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,uint256) view returns (bytes32)'
  )
];
let sdk: import('@safe-global/safe-apps-sdk').default | undefined;
async function cancellation(client: PublicClient, scope: Wallet, id: Hash) {
  const { default: SafeAppsSDK } = await import('@safe-global/safe-apps-sdk');
  sdk ??= new SafeAppsSDK();
  const details = await sdk.txs.getBySafeTxHash(id);
  const info = details.detailedExecutionInfo;
  const call = details.txData;
  if (
    details.txStatus !== 'CANCELLED' ||
    details.txHash ||
    !equal(details.safeAddress, scope.owner) ||
    !call ||
    info?.type !== 'MULTISIG' ||
    !equal(info.safeTxHash, id) ||
    !Number.isSafeInteger(info.nonce) ||
    info.nonce < 0
  )
    throw Error('Missing cancelled Safe request.');
  const address = scope.owner;
  const nonce = BigInt(info.nonce);
  const original = await client.readContract({
    address,
    abi: safeAbi,
    functionName: 'getTransactionHash',
    args: [
      call.to.value as Address,
      BigInt(call.value ?? 0),
      (call.hexData ?? '0x') as Hash,
      call.operation,
      BigInt(info.safeTxGas),
      BigInt(info.baseGas),
      BigInt(info.gasPrice),
      info.gasToken as Address,
      info.refundReceiver.value as Address,
      nonce
    ]
  });
  if (!equal(original, id)) throw Error('Unverified Safe nonce.');
  const count = (blockNumber: bigint) => client.readContract({ address, abi: safeAbi, functionName: 'nonce', blockNumber });
  const at = await nonceBlock(await client.getBlockNumber(), async (height) => (await count(height)) > nonce);
  if (!at || at < 1n) throw Error('Safe nonce not consumed.');
  const [before, after, block] = await Promise.all([
    count(at - 1n),
    count(at),
    client.getBlock({ blockNumber: at, includeTransactions: true })
  ]);
  if (before > nonce || after <= nonce || block.number !== at || !hash(block.hash)) throw Error('Missing Safe nonce transition.');
  const logs = await client.getLogs({ address, blockHash: block.hash });
  const ids = new Set<string>();
  for (const row of logs) {
    const event = safeEvent(row, address);
    if (!event) continue;
    if (
      row.removed ||
      row.blockNumber !== at ||
      !equal(row.blockHash, block.hash) ||
      !block.transactions.some((tx) => tx.hash === row.transactionHash && tx.blockNumber === at && tx.blockHash === block.hash) ||
      equal(event.id, id) ||
      ids.has(event.id.toLowerCase())
    )
      throw Error('Conflicting cancellation evidence.');
    ids.add(event.id.toLowerCase());
  }
  if (BigInt(ids.size) !== after - before || (await client.getChainId()) !== scope.chainId) throw Error('Incomplete Safe nonce evidence.');
  return { safeHash: id, status: 'cancelled' as const };
}

const registered = parseAbiItem(
  'event SubdomainRegistered(uint256 indexed parentId, uint256 indexed subdomainId, address indexed buyer, address to, address feeToken, uint256 price, string label)'
);
function matchesApplication(logs: TransactionReceipt['logs'], owner: Address, claim: SafeIntent) {
  if (claim.kind !== 'register') return false;
  const matches = logs.filter((l) => equal(l.address, claim.target) && l.topics[0] === toEventSelector(registered));
  if (matches.length !== 1) return false;
  const row = matches[0];
  const { args } = decodeEventLog({ abi: [registered], topics: row.topics, data: row.data, strict: true });
  return (
    equal(args.buyer, owner) &&
    equal(args.to, owner) &&
    args.parentId.toString() === claim.parent &&
    args.label === claim.label &&
    equal(args.feeToken, claim.feeToken) &&
    args.price.toString() === claim.price
  );
}

type Status = {
  id?: unknown;
  chainId?: unknown;
  status?: unknown;
  receipts?: {
    transactionHash?: unknown;
    blockHash?: unknown;
    blockNumber?: unknown;
    status?: unknown;
  }[];
};

export function readSafeExecution(client: PublicClient, connector: Connector | undefined, binding: Lookup, id: Hash) {
  return readWithTimeout(() => lookupSafe(client, connector, binding, id));
}

async function lookupSafe(client: PublicClient, connector: Connector | undefined, binding: Lookup, id: Hash) {
  const { owner, safe, chainId } = binding;
  if (!safe || (await client.getChainId()) !== chainId) throw Error('Safe intent or network unavailable.');
  const provider = await connectedSafe(connector, binding);
  // The provider rewrites the hash in eth_getTransactionReceipt. Ask for
  // the execution candidate and independently read its public receipt.
  const result = (await provider.request({ method: 'wallet_getCallsStatus', params: [id] })) as Status;
  if (!equal(result?.id, id) || !onChain(result.chainId, chainId)) throw Error('Conflicting Safe response.');
  if (result.status === 100 && result.receipts === undefined) return { safeHash: id, status: 'queued' as const };
  if (result.status === 400 && !result.receipts?.length) return cancellation(client, binding, id);
  if ((result.status !== 200 && result.status !== 500) || !Array.isArray(result.receipts) || result.receipts.length !== 1) {
    throw Error('Safe execution is not yet verified.');
  }
  const proof = result.receipts[0];
  if (
    !hash(proof.transactionHash) ||
    !hash(proof.blockHash) ||
    typeof proof.blockNumber !== 'string' ||
    !/^0x[0-9a-f]+$/i.test(proof.blockNumber)
  )
    throw Error('Incomplete execution reference.');
  const receipt = await client.getTransactionReceipt({ hash: proof.transactionHash });
  if (
    receipt.status !== 'success' ||
    !equal(receipt.transactionHash, proof.transactionHash) ||
    !equal(receipt.blockHash, proof.blockHash) ||
    receipt.blockNumber !== BigInt(proof.blockNumber)
  ) {
    throw Error('Inconsistent Safe execution receipt.');
  }
  const transaction = await included(client, receipt);
  if (!equal(transaction.from, receipt.from) || (await client.getChainId()) !== chainId) throw Error('Inconsistent execution transaction.');
  if (
    receipt.logs.some(
      (l) =>
        l.removed ||
        !equal(l.transactionHash, receipt.transactionHash) ||
        l.blockNumber !== receipt.blockNumber ||
        !equal(l.blockHash, receipt.blockHash)
    )
  ) {
    throw Error('Conflicting event identity.');
  }
  const { ok, logs } = executionStatus(receipt, owner, id, safe.target);
  if (result.status !== (ok ? 200 : 500) || proof.status !== (ok ? '0x1' : '0x0')) throw Error('Conflicting Safe status.');
  if (ok && !matchesApplication(logs, owner, safe)) throw Error('Matching application event unavailable.');
  return { safeHash: id, transactionHash: receipt.transactionHash, status: ok ? ('success' as const) : ('reverted' as const) };
}
