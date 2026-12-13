import { useCallback, useSyncExternalStore } from 'react';
import { readCRM, subscribeCRM } from '@/services/crm';

export function useCRM(key) {
  const snapshot = useCallback(() => readCRM(key), [key]);
  return useSyncExternalStore(subscribeCRM, snapshot, snapshot);
}
