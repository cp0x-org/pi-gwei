import type { Address, Hash } from 'viem';
import { sameHash } from './walletIdentity';

export type Scope = { owner: Address; chainId: number; operation: string };
import type { SafeIntent } from './safeEvidence';
export type Intent = Scope & { label: string; summary: string; safe?: SafeIntent; direct?: SafeIntent; delegated?: SafeIntent };
export type ReceiptStatus = 'waiting' | 'unknown' | 'confirmed' | 'reverted' | 'cancelled' | 'replaced' | 'invalidated';
type Replacement = 'repriced' | 'cancelled' | 'replaced';
interface Receipt {
  safeHash?: Hash;
  transactionHash: Hash;
  status: 'success' | 'reverted';
}
export type Proof = { nonce: number; height: string; fingerprint: Hash };
export type Lookup = {
  safe?: SafeIntent;
  delegated?: SafeIntent;
  direct?: SafeIntent;
  owner: Address;
  chainId: number;
  proof?: Proof;
  remember: (proof: Proof) => void;
};
export type Wait = (
  options: {
    hash: Hash;
    onReplaced: (event: {
      reason: Replacement;
      transactionReceipt: Receipt;
      transaction: { hash: Hash };
      replacedTransaction: { hash: Hash };
    }) => void;
  },
  binding: Lookup
) => Promise<
  Receipt | { status: 'invalidated'; originalHash: Hash } | { safeHash: Hash; status: 'queued' | 'cancelled'; transactionHash?: never }
>;

export type Tracked = Intent & {
  originalHash: Hash;
  hash: Hash;
  status: ReceiptStatus;
  replacement?: Replacement;
  proof?: Proof;
  volatile?: boolean;
  safeQueued?: boolean;
};

export const operationKey = (scope: Scope) => [scope.chainId, scope.owner.toLowerCase(), scope.operation].join(':');
export const unresolved = (row?: Tracked) => row?.status === 'waiting' || row?.status === 'unknown';

const validHash = (value: unknown): value is Hash => typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);

function validRecord(value: unknown): value is Tracked {
  if (!value || typeof value !== 'object') return false;
  const r = value as Partial<Tracked>;
  return (
    Number.isSafeInteger(r.chainId) &&
    Number(r.chainId) > 0 &&
    typeof r.owner === 'string' &&
    /^0x[0-9a-f]{40}$/i.test(r.owner) &&
    typeof r.operation === 'string' &&
    typeof r.label === 'string' &&
    typeof r.summary === 'string' &&
    (r.proof === undefined ||
      (r.proof &&
        Number.isSafeInteger(r.proof.nonce) &&
        r.proof.nonce >= 0 &&
        typeof r.proof.height === 'string' &&
        /^[0-9]{1,24}$/.test(r.proof.height) &&
        validHash(r.proof.fingerprint))) &&
    validHash(r.hash) &&
    validHash(r.originalHash) &&
    (r.replacement === undefined || ['repriced', 'cancelled', 'replaced'].includes(r.replacement)) &&
    ['waiting', 'unknown', 'confirmed', 'reverted', 'cancelled', 'replaced', 'invalidated'].includes(r.status ?? '')
  );
}

function durable(row: Tracked): Tracked {
  if (row.volatile === undefined) return row;
  const value = { ...row };
  delete value.volatile;
  return value;
}

type StoragePort = Pick<Storage, 'getItem' | 'setItem'>;
const storageKey = 'pi-gwei:receipts:v1';

// Storage contains display data and hashes only, never calldata or a signing callback.
export class ReceiptBook {
  private rows: Tracked[] = [];
  private signing = new Set<string>();
  private reads = new Map<string, Promise<Tracked>>();
  private listeners = new Set<() => void>();
  private storage?: StoragePort;

  constructor(storage?: StoragePort) {
    try {
      this.storage = storage ?? window.sessionStorage;
      const saved = JSON.parse(this.storage.getItem(storageKey) ?? '[]');
      if (Array.isArray(saved)) this.rows = saved.filter(validRecord).map(durable);
    } catch {
      // A blocked storage API cannot make a submitted hash disappear from memory.
      this.storage = undefined;
    }
  }

  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => {
      this.listeners.delete(notify);
    };
  };

  isSigning(key: string) {
    return this.signing.has(key);
  }

  latest(key: string) {
    return this.rows.find((row) => operationKey(row) === key);
  }

  history(key: string) {
    return this.rows.filter((row) => operationKey(row) === key);
  }

  private save(row: Tracked) {
    const key = operationKey(row);
    // Another observation may have supplied proof since this read began.
    const latest = this.latest(key);
    if (latest?.proof && sameHash(latest.originalHash, row.originalHash) && !row.proof) row = { ...row, proof: latest.proof };
    this.rows = [row, ...this.rows.filter((r) => operationKey(r) !== key || !sameHash(r.originalHash, row.originalHash))];
    try {
      if (!this.storage) throw new Error('Session storage unavailable');
      const records = this.rows.map(durable);
      this.storage.setItem(storageKey, JSON.stringify(records));
      this.rows = records;
      row = records[0];
    } catch {
      row = { ...row, volatile: true };
      this.rows[0] = row;
    }
    for (const notify of this.listeners) notify();
    return row;
  }

  async submit(intent: Intent, sign: () => Promise<Hash>, wait: Wait): Promise<Tracked> {
    const key = operationKey(intent);
    if (this.signing.has(key) || unresolved(this.latest(key))) throw new Error('Transaction already pending');
    this.signing.add(key);
    for (const notify of this.listeners) notify();
    try {
      const hash = await sign();
      this.save({ ...intent, hash, originalHash: hash, status: 'waiting' });
      return await this.check(key, wait);
    } finally {
      this.signing.delete(key);
      for (const notify of this.listeners) notify();
    }
  }

  // The retry path cannot access the wallet or continue another step.
  check(key: string, wait: Wait): Promise<Tracked> {
    const inflight = this.reads.get(key);
    if (inflight) return inflight;
    const row = this.latest(key);
    if (!row) return Promise.reject(new Error('No transaction to check'));
    if (!unresolved(row)) return Promise.resolve(row);
    const task = Promise.resolve()
      .then(() => this.observe(row, wait))
      .finally(() => this.reads.delete(key));
    this.reads.set(key, task);
    return task;
  }

  private async observe(initial: Tracked, wait: Wait) {
    let row = initial.status === 'waiting' ? initial : this.save({ ...initial, status: 'waiting', safeQueued: undefined });
    let ambiguous = false;
    let candidate: { hash: Hash; replacement: Replacement; status: Receipt['status'] } | undefined;
    try {
      const receipt = await wait(
        {
          hash: row.hash,
          onReplaced: ({ reason, transactionReceipt, transaction, replacedTransaction }) => {
            if (
              candidate ||
              !sameHash(replacedTransaction?.hash, row.hash) ||
              !validHash(transaction?.hash) ||
              !sameHash(transaction.hash, transactionReceipt?.transactionHash) ||
              !['repriced', 'replaced', 'cancelled'].includes(reason)
            ) {
              ambiguous = true;
              return;
            }
            // Keep the original proof bound to the original hash until both
            // observer results agree and the replacement has a final status.
            candidate = { hash: transactionReceipt.transactionHash, replacement: reason, status: transactionReceipt.status };
          }
        },
        {
          owner: row.owner,
          safe: row.safe,
          delegated: row.delegated,
          direct: row.direct,
          chainId: row.chainId,
          proof: row.proof,
          remember: (proof) => {
            const current = this.latest(operationKey(row));
            if (!current || !unresolved(current) || !sameHash(current.originalHash, row.originalHash) || current.safe) return;
            const prior = current.proof;
            if (prior) {
              if (prior.nonce !== proof.nonce || !sameHash(prior.fingerprint, proof.fingerprint)) throw Error('Conflicting nonce evidence');
              if (prior.height !== '0' || proof.height === '0') return;
            }
            row = this.save({ ...current, proof });
          }
        }
      );
      if (receipt.status === 'invalidated') {
        const proven =
          (row.delegated || row.direct) &&
          !row.safe &&
          row.proof &&
          !ambiguous &&
          !candidate &&
          sameHash(receipt.originalHash, row.originalHash);
        return this.save({ ...row, status: proven ? 'invalidated' : 'unknown' });
      }
      if (receipt.status === 'queued' || receipt.status === 'cancelled') {
        if (!row.safe || ambiguous || candidate || !sameHash(receipt.safeHash, row.originalHash) || receipt.transactionHash !== undefined) {
          return this.save({ ...row, status: 'unknown' });
        }
        return this.save(receipt.status === 'queued' ? { ...row, status: 'unknown', safeQueued: true } : { ...row, status: 'cancelled' });
      }
      if (row.safe !== undefined) {
        if (
          ambiguous ||
          candidate ||
          !sameHash(receipt.safeHash, row.originalHash) ||
          !validHash(receipt.transactionHash) ||
          sameHash(receipt.transactionHash, row.originalHash) ||
          !['success', 'reverted'].includes(receipt.status)
        ) {
          return this.save({ ...row, status: 'unknown' });
        }
        return this.save({ ...row, hash: receipt.transactionHash, status: receipt.status === 'success' ? 'confirmed' : 'reverted' });
      }
      if (
        ambiguous ||
        !sameHash(receipt.transactionHash, candidate?.hash ?? row.hash) ||
        (candidate && candidate.status !== receipt.status) ||
        (receipt.status !== 'success' && receipt.status !== 'reverted')
      ) {
        return this.save({ ...row, status: 'unknown' });
      }
      if (candidate) row = { ...row, hash: candidate.hash, replacement: candidate.replacement };
      const status =
        row.replacement === 'cancelled' || row.replacement === 'replaced'
          ? row.replacement
          : receipt.status === 'success'
            ? 'confirmed'
            : 'reverted';
      return this.save({ ...row, status });
    } catch {
      return this.save({ ...row, status: 'unknown' });
    }
  }
}

export const receipts = new ReceiptBook();
