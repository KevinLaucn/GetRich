import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { appQueryClient, broadcastQueryInvalidation, getMemoryCacheScope, subscribeCacheScope } from '@/lib/query-client';
import { listScheduledMail, type ScheduledMailItem } from '@/services/mail-scheduled';
import { localMailDraftStore } from './local-mail-drafts';

type Pointer = { mailbox: string; id: string; accountId: string; key: string };
const scheduledKey = 'volatile-mail-scheduled';

export function invalidateScheduledMail(sender: string) {
  void appQueryClient.invalidateQueries({ queryKey: [scheduledKey, getMemoryCacheScope(), sender] });
  // Only tell peers that something changed. Each window looks up its own
  // authenticated mailbox directory, local checkpoints and authorized jobs.
  broadcastQueryInvalidation([scheduledKey]);
}

function listQuery(scope: string, sender: string, owner: string) {
  return {
    queryKey: [scheduledKey, scope, sender, owner],
    queryFn: ({ signal }: { signal: AbortSignal }) => listScheduledMail(sender, signal),
    staleTime: 0, gcTime: 0, retry: false,
    meta: { persist: false },
  };
}

// A scheduled message belongs to the server. Only keep local draft pointers
// while waiting, never an in-memory closure containing the MIME or attachments.
export function useScheduledMail(owner: string, mailboxes: string, activeFolder?: string) {
  const scope = useSyncExternalStore(subscribeCacheScope, getMemoryCacheScope);
  const refresh = useCallback(() => {
    void appQueryClient.invalidateQueries({ queryKey: [scheduledKey, scope, 'index'] });
  }, [scope]);
  // A peer may add the first reservation while this window has no sender
  // queries. Keep the sparse IDB index observable independently of the list.
  const index = useQuery({
    queryKey: [scheduledKey, scope, 'index', owner, mailboxes],
    enabled: Boolean(owner && mailboxes !== '[]'),
    queryFn: async ({ signal }): Promise<Pointer[]> => {
      const ids = JSON.parse(mailboxes) as string[];
      const groups = await Promise.all(ids.map(async mailbox => {
        const rows = await localMailDraftStore(owner, mailbox).listPending();
        return rows.flatMap(({ scheduledAt, accountId, sendIntent, id }) =>
          scheduledAt && sendIntent && accountId && ids.includes(accountId)
            ? [{ mailbox, id, accountId, key: sendIntent }] : []);
      }));
      if (signal.aborted || scope !== getMemoryCacheScope()) throw new DOMException('Session changed', 'AbortError');
      return groups.flat();
    },
    networkMode: 'always', staleTime: 0, gcTime: 0, retry: false,
    refetchOnWindowFocus: true, refetchOnReconnect: true,
    refetchInterval: query => query.state.status === 'error' ? 30_000 : false,
    meta: { persist: false },
  });
  useEffect(() => {
    if (!owner || mailboxes === '[]') return;
    // Two non-minimized desktop windows can exchange focus without any
    // visibilitychange. Also work when BroadcastChannel is unavailable.
    const resume = () => {
      if (scope === getMemoryCacheScope() && document.visibilityState === 'visible') {
        void appQueryClient.invalidateQueries({ queryKey: [scheduledKey, scope] }, { cancelRefetch: false });
      }
    };
    window.addEventListener('focus', resume);
    window.addEventListener('pageshow', resume);
    return () => {
      window.removeEventListener('focus', resume);
      window.removeEventListener('pageshow', resume);
    };
  }, [mailboxes, owner, scope]);

  const pointers = index.data ?? [];
  const senders = new Set(pointers.map(p => p.accountId));
  if (activeFolder) senders.add(activeFolder);
  const accounts = [...senders];
  const results = useQueries({
    queries: accounts.map(sender => ({
      ...listQuery(scope, sender, owner),
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
      refetchInterval: (query: { state: { data?: ScheduledMailItem[]; status: string } }) => {
        // Catch changes from another device during long foreground sessions.
        // Never park a timer for the full duration of a distant reservation.
        const interval = sender === activeFolder ? 60_000 : 300_000;
        if (query.state.status === 'error') return 60_000;
        const next = query.state.data?.reduce((time, row) => Math.min(time, Date.parse(row.scheduledAt)), Infinity) ?? Infinity;
        const remaining = next - Date.now();
        return remaining < 0 ? 60_000 : Math.min(interval, Math.max(1_000, remaining + 500));
      },
    })),
  });
  const confirmed: string[] = [];
  const missing: string[] = [];
  const byKey = new Map(pointers.map(p => [p.key, p]));
  const reservations = results.map(result =>
    new Map(result.data?.map(item => [item.requestKey, Date.parse(item.scheduledAt)])));
  for (const pointer of pointers) {
    const sender = accounts.indexOf(pointer.accountId);
    if (reservations[sender]?.has(pointer.key)) confirmed.push(pointer.key);
    else if (results[sender]?.isSuccess) missing.push(pointer.key);
  }
  const keys = JSON.stringify(confirmed.sort());
  const scheduled = useMemo(() => new Set<string>(JSON.parse(keys)), [keys]);
  // A missing row can mean dispatch, cancellation or a lost POST response.
  // Only the existing status protocol can release the original checkpoint.
  return {
    scheduled, byKey, missing: JSON.stringify(missing.sort()), refresh,
    async verifyReservations(sender: string) {
      // A click can beat the focus/peer invalidation. Join any in-flight
      // grouped read, never use a stale reservation to bypass a send fence.
      if (!navigator.onLine || scope !== getMemoryCacheScope()) return;
      return appQueryClient.fetchQuery(listQuery(scope, sender, owner)).catch(() => undefined);
    },
    folder: activeFolder ? results[accounts.indexOf(activeFolder)] : undefined,
  };
}
