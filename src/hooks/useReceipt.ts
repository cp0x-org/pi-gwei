import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useAccount, usePublicClient } from 'wagmi';
import { submissionMode, readSafeExecution, readDelegatedExecution } from 'utils/safeEvidence';
import { waitForBoundReceipt } from 'utils/transactionLookup';
import { operationKey, receipts, unresolved, type Scope, type Wait } from 'utils/receipts';

export function useReceipt(scope: Scope | undefined) {
  const key = scope ? operationKey(scope) : '';
  const chainId = scope?.chainId;
  const client = usePublicClient({ chainId });
  const account = useAccount();
  const connector = account.connector;
  const prepare = async () => {
    if (
      !client ||
      !scope ||
      account.chainId !== chainId ||
      account.address?.toLowerCase() !== scope.owner.toLowerCase() ||
      client.chain.id !== chainId
    )
      throw Error('The submitting wallet or network is unavailable.');
    return submissionMode(client, scope, connector);
  };
  const snapshot = useCallback(() => (key ? receipts.latest(key) : undefined), [key]);
  const transaction = useSyncExternalStore(receipts.subscribe, snapshot, () => undefined);
  const signing = useSyncExternalStore(
    receipts.subscribe,
    () => receipts.isSigning(key),
    () => false
  );
  const wait = useCallback<Wait>(
    async (options, binding) => {
      if (!client || client.chain.id !== chainId) throw new Error('Original network is unavailable');
      if (binding.chainId !== chainId) throw Error('Unexpected receipt network');
      if (binding.safe !== undefined) return readSafeExecution(client, connector, binding, options.hash);
      if (binding.delegated || binding.direct) return readDelegatedExecution(client, binding, options);
      return waitForBoundReceipt(client, options, binding);
    },
    [client, chainId, connector]
  );
  const check = useCallback(() => receipts.check(key, wait), [key, wait]);

  // A full reload loses the promise, not the transaction. Remounts in
  // this tab join the existing observation. A timeout requires a read retry.
  useEffect(() => {
    if (transaction?.status === 'waiting') void check();
  }, [transaction, check]);

  const explorer = client?.chain.id === chainId ? client?.chain.blockExplorers?.default.url : undefined;
  return { key, transaction, wait, check, explorer, signing, prepare, pending: unresolved(transaction) };
}
