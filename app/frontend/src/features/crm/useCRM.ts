import { useCallback, useSyncExternalStore } from 'react';
import { readCRM, subscribeCRM, type CrmDataSnapshot } from './crm-browser-store.ts';

export function useCRM(key: string | null = null): CrmDataSnapshot {
  const snapshot = useCallback(() => readCRM(key), [key]);
  return useSyncExternalStore(subscribeCRM, snapshot, snapshot);
}
