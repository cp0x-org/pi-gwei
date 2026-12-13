import { decodeEventLog, parseAbiItem, toEventSelector, type Address, type Hash, type PublicClient, type TransactionReceipt } from 'viem';
import type { Lookup, Scope } from './receipts';
import { included } from './transactionLookup';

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

export async function submissionMode(client: PublicClient, scope: Wallet, connector?: Connector) {
  if ((await client.getChainId()) !== scope.chainId) throw Error('RPC network mismatch.');
  const code = await client.request({ method: 'eth_getCode', params: [scope.owner, 'latest'] });
  if (typeof code !== 'string' || !/^0x(?:[0-9a-f]{2})*$/i.test(code)) throw Error('Cannot verify the connected account.');
  if (connector?.id === 'safe' || connector?.type === 'safe') {
    await connectedSafe(connector, scope);
    if (code === '0x') throw Error('Safe is not deployed on this network.');
    return 'safe' as const;
  }
  if (code !== '0x') throw Error('This contract wallet is not supported. Connect through Safe or use a direct account.');
  return 'direct' as const;
}

const success = toEventSelector('ExecutionSuccess(bytes32,uint256)');
const failure = toEventSelector('ExecutionFailure(bytes32,uint256)');

function executionStatus(receipt: TransactionReceipt, owner: Address, id: Hash) {
  const events = receipt.logs.filter((l) => equal(l.address, owner) && (l.topics[0] === success || l.topics[0] === failure));
  if (events.length !== 1) throw Error('Missing or ambiguous Safe execution.');
  const row = events[0];
  // Safe 1.3 kept the hash in data. The later event indexes it.
  const observed =
    row.topics.length === 2 && row.data.length === 66
      ? row.topics[1]
      : row.topics.length === 1 && row.data.length === 130
        ? row.data.slice(0, 66)
        : undefined;
  if (!equal(observed, id) || !/^0x[0-9a-f]+$/i.test(row.data)) throw Error('Wrong Safe operation.');
  return row.topics[0] === success;
}

const registered = parseAbiItem(
  'event SubdomainRegistered(uint256 indexed parentId, uint256 indexed subdomainId, address indexed buyer, address to, address feeToken, uint256 price, string label)'
);
function matchesApplication(receipt: TransactionReceipt, owner: Address, claim: SafeIntent) {
  if (claim.kind !== 'register') return false;
  const matches = receipt.logs.filter((l) => equal(l.address, claim.target) && l.topics[0] === toEventSelector(registered));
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

export async function readSafeExecution(client: PublicClient, connector: Connector | undefined, binding: Lookup, id: Hash) {
  const { owner, safe, chainId } = binding;
  if (!safe || (await client.getChainId()) !== chainId) throw Error('Safe intent or network unavailable.');
  const provider = await connectedSafe(connector, binding);
  // The provider rewrites the hash in eth_getTransactionReceipt. Ask for
  // the execution candidate and independently read its public receipt.
  const result = (await provider.request({ method: 'wallet_getCallsStatus', params: [id] })) as Status;
  if (
    !equal(result?.id, id) ||
    !onChain(result.chainId, chainId) ||
    (result.status !== 200 && result.status !== 500) ||
    !Array.isArray(result.receipts) ||
    result.receipts.length !== 1
  ) {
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
  const ok = executionStatus(receipt, owner, id);
  if (result.status !== (ok ? 200 : 500) || proof.status !== (ok ? '0x1' : '0x0')) throw Error('Conflicting Safe status.');
  if (ok && !matchesApplication(receipt, owner, safe)) throw Error('Matching application event unavailable.');
  return { safeHash: id, transactionHash: receipt.transactionHash, status: ok ? ('success' as const) : ('reverted' as const) };
}
