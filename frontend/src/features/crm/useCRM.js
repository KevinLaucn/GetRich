import { useCallback, useSyncExternalStore } from 'react';
import { readCRM, subscribeCRM } from './crm-browser-store.js';

export function useCRM(key) {
  const snapshot = useCallback(() => readCRM(key), [key]);
  return useSyncExternalStore(subscribeCRM, snapshot, snapshot);
}
