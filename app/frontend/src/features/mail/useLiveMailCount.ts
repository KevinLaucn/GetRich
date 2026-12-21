import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { cachePolicies, queryKeys } from '@/lib/query-client';
import { readNylasMailboxCounts, readNylasUnreadCount } from '@/services/integrations/nylas';

interface CountLoaderResult {
  count: number | null;
  incomplete?: boolean;
}

type CountLoader = (account: string, signal: AbortSignal) => Promise<CountLoaderResult>;

const loadUnread: CountLoader = async (account, signal) => {
  const { unreadCount } = await readNylasUnreadCount(account, signal);
  return { count: unreadCount ?? null, incomplete: unreadCount == null };
};

function useLiveMailCount(
  account: string | null | undefined,
  load: CountLoader,
  refreshInterval: number,
): { count: number | null; refresh: () => Promise<void> } {
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => queryKeys.mail.unreadCount(account ?? ''), [account]);

  const query = useQuery<number | null>({
    queryKey,
    enabled: Boolean(account),
    staleTime: cachePolicies.unreadCount.staleTime,
    gcTime: cachePolicies.unreadCount.gcTime,
    refetchOnWindowFocus: true,
    refetchInterval: () =>
      typeof document !== 'undefined' && document.visibilityState === 'visible'
        ? refreshInterval
        : false,
    queryFn: async ({ signal }) => {
      if (!account) return null;
      const { count, incomplete } = await load(account, signal);
      if (incomplete) {
        return queryClient.getQueryData<number | null>(queryKey) ?? null;
      }
      return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : null;
    },
  });

  const refresh = useCallback(async () => {
    if (!account || (typeof document !== 'undefined' && document.visibilityState !== 'visible')) {
      return;
    }
    await queryClient.invalidateQueries({ queryKey });
  }, [account, queryClient, queryKey]);

  useEffect(() => {
    if (!account || typeof document === 'undefined') return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void queryClient.invalidateQueries({ queryKey });
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [account, queryClient, queryKey]);

  return { count: account ? (query.data ?? null) : null, refresh };
}

export const useLiveUnreadCount = (account: string | null | undefined) =>
  useLiveMailCount(account, loadUnread, 60_000);

const visibleCount = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

export function useLiveMailTotal(account: string | null | undefined, archiveRevision?: string | null) {
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => [...queryKeys.mail.totalCount(account ?? ''), 'sidebar-v2'] as const, [account]);
  const previous = useRef({ account, archiveRevision });
  const query = useQuery({
    queryKey,
    enabled: Boolean(account),
    ...cachePolicies.unreadCount,
    refetchOnWindowFocus: true,
    queryFn: async ({ signal }) => {
      if (!account) return null;
      const res = await readNylasMailboxCounts(account, signal);
      return {
        count: visibleCount(res.allCount),
        importantCount: visibleCount(res.importantCount),
        junkUnreadCount: visibleCount(res.junkUnreadCount),
        trashUnreadCount: visibleCount(res.trashUnreadCount),
      };
    },
  });
  const refresh = useCallback(async () => {
    if (account) await queryClient.invalidateQueries({ queryKey });
  }, [account, queryClient, queryKey]);

  useEffect(() => {
    const last = previous.current;
    previous.current = { account, archiveRevision };
    if (account === last.account && archiveRevision !== last.archiveRevision) void refresh();
  }, [account, archiveRevision, refresh]);

  return {
    count: account ? query.data?.count ?? null : null,
    importantCount: account ? query.data?.importantCount ?? null : null,
    junkUnreadCount: account ? query.data?.junkUnreadCount ?? null : null,
    trashUnreadCount: account ? query.data?.trashUnreadCount ?? null : null,
    refresh,
  };
}
