import { useCallback, useEffect, useRef } from 'react';
import { useQueryClient, type NetworkMode } from '@tanstack/react-query';
import { useInfiniteList } from '@/hooks/list';

export interface LiveMailPageResponse<TItem, K extends string> {
  nextCursor?: string | null;
  refreshing?: boolean | null;
  source?: string | null;
  [key: string]: unknown;
}

export type FetchLiveMailPage<TItem extends { id: string }, K extends string> = (
  cursor: string | null,
  signal: AbortSignal,
) => Promise<LiveMailPageResponse<TItem, K> & Record<K, TItem[]>>;

export interface UseLiveMailPageOptions {
  staleTime?: number;
  gcTime?: number;
  maxPages?: number;
  enabled?: boolean;
  refreshHeadOnly?: boolean;
  networkMode?: NetworkMode;
}

export function useLiveMailPage<TItem extends { id: string }, K extends string>(
  queryKey: readonly unknown[],
  fetchPage: FetchLiveMailPage<TItem, K>,
  collection: K,
  options?: UseLiveMailPageOptions,
) {
  type PageType = LiveMailPageResponse<TItem, K> & Record<K, TItem[]>;

  const getItems = useCallback((page: PageType) => page[collection] ?? [], [collection]);
  const setItems = useCallback(
    (page: PageType, items: TItem[]): PageType => ({ ...page, [collection]: items }),
    [collection],
  );
  const getItemKey = useCallback((item: TItem) => item.id, []);
  const getNextPageParam = useCallback((lastPage: PageType) => lastPage.nextCursor ?? null, []);
  const queryClient = useQueryClient();
  const queryFn = useCallback(
    ({ pageParam, signal }: { pageParam: string | null; signal: AbortSignal }) => fetchPage(pageParam, signal),
    [fetchPage],
  );
  const retry = useCallback(
    (failureCount: number, error: unknown) => failureCount < 1 &&
      (error as { code?: string } | null)?.code !== 'mail_cursor_expired',
    [],
  );
  const list = useInfiniteList<PageType, TItem, string | null>({
    queryKey,
    queryFn,
    getNextPageParam,
    getItems,
    setItems,
    getItemKey,
    staleTime: options?.staleTime,
    gcTime: options?.gcTime,
    maxPages: options?.maxPages,
    enabled: options?.enabled,
    networkMode: options?.networkMode,
    refetchOnWindowFocus: false,
    refreshHeadOnReconnect: options?.refreshHeadOnly,
    retry,
  });

  const cursor =
    list.hasNextPage && list.pages.length
      ? (list.pages[list.pages.length - 1]?.nextCursor ?? null)
      : null;
  const refreshing = list.pages[0]?.refreshing === true;
  const source = list.pages[0]?.source ?? null;

  const expiredCursor = (list.nextPageError as { code?: string } | null)?.code === 'mail_cursor_expired'
    ? list.nextPageError : null;
  const recovery = useRef<{ error: unknown; request: Promise<void> } | null>(null);
  const recoverCursor = useCallback(() => {
    if (!expiredCursor) return Promise.resolve();
    if (recovery.current?.error === expiredCursor) return recovery.current!.request;
    // resetQueries already refetches the active query. A second refetch can
    // race the restored list and unnecessarily reset its fresh cursor.
    const request = queryClient.resetQueries({ queryKey, exact: true, type: 'active' }, { cancelRefetch: false });
    recovery.current = { error: expiredCursor, request };
    return request;
  }, [expiredCursor, queryClient, queryKey]);

  useEffect(() => {
    if (!expiredCursor) {
      recovery.current = null;
      return;
    }
    if (options?.enabled !== false) void recoverCursor();
  }, [expiredCursor, options?.enabled, recoverCursor]);

  const load = useCallback(
    async (nextCursor: string | null = null) => {
      if (expiredCursor) return recoverCursor();
      if (options?.refreshHeadOnly && list.headError) {
        await list.refreshHead();
        return;
      }
      if (nextCursor) {
        await list.fetchNextPage();
        return;
      }
      await list.refetch();
    },
    [expiredCursor, list, options?.refreshHeadOnly, recoverCursor],
  );

  const refresh = useCallback(
    async (_options?: { manual?: boolean }) => {
      if (expiredCursor) return recoverCursor();
      if (options?.refreshHeadOnly) {
        if (_options?.manual && list.pages.length > 1) {
          await list.refreshLoadedPages();
        } else {
          await list.refreshHead({ reportError: _options?.manual === true });
        }
      } else {
        await list.invalidate();
      }
    },
    [expiredCursor, list, options?.refreshHeadOnly, recoverCursor],
  );

  return {
    entries: list.items,
    cursor,
    pending: list.isPending || list.isFetchingNextPage || Boolean(expiredCursor),
    fetching: list.isFetching,
    error: expiredCursor ? null : list.error,
    refreshing,
    source,
    pages: list.pages.length,
    load,
    refresh,
    refreshHead: list.refreshHead,
    updateEntry: list.updateItem,
    restoreEntry: list.restoreItem,
  };
}
