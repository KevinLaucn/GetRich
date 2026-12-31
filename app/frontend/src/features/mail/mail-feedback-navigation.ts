import { useSyncExternalStore } from 'react';
import { subscribeToPath } from '@/lib/browser-navigation';
import { getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';
import { writeMailFolderToUrl } from './mail-location';

// The notification outlives its inbox component. Navigate to the real folder
// and let the mounted inbox consume the original mailbox and local identifiers.
// No draft, job or account data is written into the URL or browser history.
type MailTarget =
  | { mailbox: string; folder: '已发送'; jobId: string | null }
  | { mailbox: string; folder: '定时发送' }
  | { mailbox: string; folder: '草稿'; id: string; updatedAt: number };
const subscribers = new Set<() => void>();
let pending: MailTarget | null = null;
let stop: (() => void) | undefined;

export function consumeMailTarget(target: MailTarget) {
  if (target !== pending) return false;
  stop?.();
  stop = undefined;
  pending = null;
  for (const listener of subscribers) listener();
  return true;
}

export function openMailTarget(target: MailTarget, scope: string) {
  if (scope !== getMemoryCacheScope()) return;
  if (pending) consumeMailTarget(pending);
  writeMailFolderToUrl(target.folder);
  pending = target;
  const cancel = () => consumeMailTarget(target);
  const offPath = subscribeToPath(cancel);
  const offScope = subscribeCacheScope(cancel);
  stop = () => { offPath(); offScope(); };
  for (const listener of subscribers) listener();
}

function subscribe(listener: () => void) {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
}

export function useMailTarget() {
  return useSyncExternalStore(subscribe, () => pending);
}
