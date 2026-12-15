import { useCallback, useEffect, useRef, useState } from 'react';
import { readNylasMailTotal, readNylasUnreadCount } from '@/services/integrations/nylas';

interface CountLoaderResult {
  count: number | null;
  incomplete?: boolean;
}

type CountLoader = (account: string, signal: AbortSignal) => Promise<CountLoaderResult>;

const loadUnread: CountLoader = async (account, signal) => {
  const { unreadCount } = await readNylasUnreadCount(account, signal);
  return { count: unreadCount ?? null, incomplete: unreadCount == null };
};

const loadTotal: CountLoader = async (account, signal) => {
  const res = await readNylasMailTotal(account, signal);
  const lowerBound =
    'lowerBound' in res && typeof (res as { lowerBound?: boolean }).lowerBound === 'boolean'
      ? (res as { lowerBound?: boolean }).lowerBound
      : undefined;
  // An explicit unknown total hides the badge; a network error retains the last known result.
  return { count: lowerBound === true ? null : (res.totalCount ?? null) };
};

function useLiveMailCount(
  account: string | null | undefined,
  load: CountLoader,
  refreshInterval: number,
  revision?: string | null,
): { count: number | null; refresh: () => Promise<void> } {
  const [result, setResult] = useState<{ account: string; count: number | null } | null>(null);
  const request = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    if (!account || document.visibilityState !== 'visible' || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    try {
      const { count, incomplete } = await load(account, controller.signal);
      if (!controller.signal.aborted && !incomplete) {
        setResult({
          account,
          count:
            typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : null,
        });
      }
    } catch {
      // Do not turn a temporary provider error into a definitive zero.
    } finally {
      if (request.current === controller) request.current = null;
    }
  }, [account, load]);

  useEffect(() => {
    if (!account) return;
    void refresh();
    const timer = window.setInterval(refresh, refreshInterval);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      request.current?.abort();
      request.current = null;
    };
  }, [account, refresh, refreshInterval, revision]);

  // Never show a number from the mailbox the user just switched away from.
  const current = account && result?.account === account ? result : null;
  return { count: current?.count ?? null, refresh };
}

export const useLiveUnreadCount = (account: string | null | undefined) =>
  useLiveMailCount(account, loadUnread, 60_000);

export const useLiveMailTotal = (account: string | null | undefined, archiveRevision?: string | null) =>
  useLiveMailCount(account, loadTotal, 30 * 60_000, archiveRevision);
