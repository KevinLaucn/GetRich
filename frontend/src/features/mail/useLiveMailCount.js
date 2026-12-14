import { useCallback, useEffect, useRef, useState } from 'react';
import { readNylasMailTotal, readNylasUnreadCount } from '@/services/integrations/nylas';

const loadUnread = async (account, signal) => ({
  count: (await readNylasUnreadCount(account, signal)).unreadCount,
});
const loadTotal = async (account, signal) => {
  const { totalCount, lowerBound } = await readNylasMailTotal(account, signal);
  // A legacy response or unfinished scan must not replace an exact total.
  return { count: totalCount, incomplete: lowerBound === true || totalCount === null };
};

function useLiveMailCount(account, load, refreshInterval) {
  const [result, setResult] = useState(null);
  const request = useRef(null);
  const refresh = useCallback(async () => {
    if (!account || document.visibilityState !== 'visible' || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    try {
      const { count, incomplete } = await load(account, controller.signal);
      if (!controller.signal.aborted && !incomplete)
        setResult({
          account,
          count: Number.isSafeInteger(count) && count >= 0 ? count : null,
        });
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
  }, [account, refresh, refreshInterval]);

  // Never show a number from the mailbox the user just switched away from.
  const current = account && result?.account === account ? result : null;
  return { count: current?.count ?? null, refresh };
}

export const useLiveUnreadCount = (account) => useLiveMailCount(account, loadUnread, 60_000);
export const useLiveMailTotal = (account) => useLiveMailCount(account, loadTotal, 30 * 60_000);
