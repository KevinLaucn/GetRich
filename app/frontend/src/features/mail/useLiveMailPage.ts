import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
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
    async ({ pageParam, signal }: { pageParam: string | null; signal: AbortSignal }) => {
      try {
        return await fetchPage(pageParam, signal);
      } catch (error) {
        if (pageParam !== null && (error as { code?: string } | null)?.code === 'mail_cursor_expired') {
          queueMicrotask(() => {
            void queryClient.resetQueries({ queryKey, exact: true }).then(() =>
              queryClient.refetchQueries({ queryKey, exact: true }),
            );
          });
        }
        throw error;
      }
    },
    [fetchPage, queryClient, queryKey],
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
    refetchOnWindowFocus: false,
  });

  const cursor =
    list.hasNextPage && list.pages.length
      ? (list.pages[list.pages.length - 1]?.nextCursor ?? null)
      : null;
  const refreshing = list.pages[0]?.refreshing === true;
  const source = list.pages[0]?.source ?? null;

  const isCursorExpired = () =>
    (list.error as { code?: string } | null)?.code === 'mail_cursor_expired';

  const load = useCallback(
    async (nextCursor: string | null = null) => {
      if (isCursorExpired()) {
        await queryClient.resetQueries({ queryKey, exact: true });
        await list.refetch();
        return;
      }
      if (nextCursor) {
        await list.fetchNextPage();
        return;
      }
      await list.refetch();
    },
    [list, queryClient, queryKey],
  );

  const refresh = useCallback(
    async (_options?: { manual?: boolean }) => {
      if (isCursorExpired()) {
        await queryClient.resetQueries({ queryKey, exact: true });
      }
      await list.invalidate();
    },
    [list, queryClient, queryKey],
  );

  return {
    entries: list.items,
    cursor,
    pending: list.isPending || list.isFetchingNextPage,
    error: list.error,
    refreshing,
    source,
    pages: list.pages.length,
    load,
    refresh,
    updateEntry: list.updateItem,
    restoreEntry: list.restoreItem,
  };
}
