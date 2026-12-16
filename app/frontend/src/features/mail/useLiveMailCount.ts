import { useCallback, useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { cachePolicies, queryKeys } from '@/lib/query-client';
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
  kind: 'unread' | 'total',
  load: CountLoader,
  refreshInterval: number,
  revision?: string | null,
): { count: number | null; refresh: () => Promise<void> } {
  const queryClient = useQueryClient();
  const queryKey =
    kind === 'unread'
      ? queryKeys.mail.unreadCount(account ?? '')
      : ([...queryKeys.mail.totalCount(account ?? ''), revision ?? ''] as const);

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
  useLiveMailCount(account, 'unread', loadUnread, 60_000);

export const useLiveMailTotal = (account: string | null | undefined, archiveRevision?: string | null) =>
  useLiveMailCount(account, 'total', loadTotal, 30 * 60_000, archiveRevision);
