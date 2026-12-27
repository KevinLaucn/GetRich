import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  isCancelledError,
  onlineManager,
  useInfiniteQuery,
  useIsFetching,
  useQueryClient,
  type InfiniteData,
  type NetworkMode,
} from '@tanstack/react-query';
import {
  LIST_DEFAULTS,
  batchUpdateItemsInPages,
  flattenPages,
  prependItemInPages,
  removeItemsInPages,
  restoreItemInPages,
  updateItemInPages,
  upsertItemInPages,
} from '@/lib/list';
import { listHeadQueryKey, refreshInfiniteListHead, registerActiveListHead } from '@/lib/list/head-refresh';

export interface UseInfiniteListOptions<TPage, TItem, TCursor = string | null> {
  queryKey: readonly unknown[];
  queryFn: (ctx: { pageParam: TCursor | null; signal: AbortSignal }) => Promise<TPage>;
  getNextPageParam: (lastPage: TPage) => TCursor | null | undefined;
  getItems: (page: TPage) => readonly TItem[];
  setItems: (page: TPage, items: TItem[]) => TPage;
  getItemKey: (item: TItem) => string;
  hasMore?: (lastPage: TPage) => boolean | undefined;
  staleTime?: number;
  gcTime?: number;
  maxPages?: number;
  enabled?: boolean;
  refetchOnWindowFocus?: boolean;
  refreshHeadOnReconnect?: boolean;
  retry?: (failureCount: number, error: unknown) => boolean;
  networkMode?: NetworkMode;
}

export function useInfiniteList<TPage, TItem, TCursor = string | null>({
  queryKey,
  queryFn,
  getNextPageParam,
  getItems,
  setItems,
  getItemKey,
  hasMore,
  staleTime = LIST_DEFAULTS.staleTimeMs,
  gcTime = LIST_DEFAULTS.gcTimeMs,
  maxPages,
  enabled = true,
  refetchOnWindowFocus = false,
  refreshHeadOnReconnect = false,
  retry,
  networkMode,
}: UseInfiniteListOptions<TPage, TItem, TCursor>) {
  const queryClient = useQueryClient();

  const query = useInfiniteQuery<
    TPage,
    unknown,
    InfiniteData<TPage, TCursor | null>,
    readonly unknown[],
    TCursor | null
  >({
    queryKey,
    initialPageParam: null,
    queryFn: ({ pageParam, signal }) =>
      queryFn({ pageParam: (pageParam ?? null) as TCursor | null, signal }),
    getNextPageParam: (lastPage, allPages) => {
      if (hasMore?.(lastPage) === false) return undefined;
      const next = getNextPageParam(lastPage);
      if (next == null) return undefined;
      const nextStr = String(next);
      if (!nextStr) return undefined;
      const priorPages = allPages.slice(0, -1);
      if (priorPages.some((p) => String(getNextPageParam(p) ?? '') === nextStr)) {
        return undefined;
      }
      return next;
    },
    staleTime,
    gcTime,
    maxPages,
    enabled,
    ...(networkMode ? { networkMode } : {}),
    ...(retry ? { retry } : {}),
    refetchOnMount: false,
    refetchOnWindowFocus,
    refetchOnReconnect: refreshHeadOnReconnect ? false : undefined,
  });

  const serializedKey = useMemo(() => JSON.stringify(queryKey), [queryKey]);
  const headFetching = useIsFetching({ queryKey: listHeadQueryKey(queryKey), exact: true }) > 0;
  const [headError, setHeadError] = useState<{ scope: string; value: unknown }>();
  const mountedScope = useRef<string | null>(null);
  const loadedRefresh = useRef<{ scope: string; request: Promise<void> } | null>(null);
  const refreshHead = useCallback(async ({ reportError = true } = {}) => {
    if (!enabled) return;
    const full = loadedRefresh.current;
    if (full?.scope === serializedKey) return full.request;
    setHeadError(undefined);
    try {
      await refreshInfiniteListHead({
        queryClient, queryKey, read: (signal) => queryFn({ pageParam: null, signal }),
        getNextPageParam, getItems, setItems, getItemKey,
      });
    } catch (error) {
      // Keep the last good entries. Manual refresh can show the existing retry UI.
      if (reportError && !isCancelledError(error) && mountedScope.current === serializedKey) {
        setHeadError({ scope: serializedKey, value: error });
      }
    }
  }, [enabled, getItemKey, getItems, getNextPageParam, queryClient, queryFn, queryKey, serializedKey, setItems]);

  useEffect(() => {
    if (!enabled) return;
    mountedScope.current = serializedKey;
    const state = queryClient.getQueryState<InfiniteData<TPage, TCursor | null>>(queryKey);
    if (state?.data?.pages.length && state.fetchStatus === 'idle' &&
        (state.isInvalidated || Date.now() - state.dataUpdatedAt >= staleTime)) {
      void refreshHead({ reportError: false });
    }
    const unregister = refreshHeadOnReconnect
      ? registerActiveListHead(queryClient, queryKey, () => refreshHead({ reportError: false }))
      : undefined;
    const unsubscribe = refreshHeadOnReconnect
      ? onlineManager.subscribe((online) => {
          const current = queryClient.getQueryState(queryKey);
          if (!online) return;
          if (!current?.data) {
            if (current?.fetchStatus === 'idle') void queryClient.refetchQueries({ queryKey, exact: true, type: 'active' });
          } else {
            void refreshHead({ reportError: false });
          }
        })
      : undefined;
    return () => {
      mountedScope.current = null;
      unregister?.();
      unsubscribe?.();
    };
  }, [enabled, queryClient, queryKey, refreshHead, refreshHeadOnReconnect, serializedKey, staleTime]);

  const pages = query.data?.pages ?? [];
  const items = useMemo(
    () => flattenPages(pages, getItems, getItemKey),
    [getItemKey, getItems, pages],
  );

  const fetchNextPage = useCallback(async () => {
    if (!query.hasNextPage || query.isFetchingNextPage) return;
    const head = queryClient.getQueryCache().find({ queryKey: listHeadQueryKey(queryKey), exact: true });
    if (head?.state.fetchStatus === 'fetching') await head.promise?.catch(() => undefined);
    if (mountedScope.current !== serializedKey) return;
    await query.fetchNextPage({ cancelRefetch: false });
  }, [query, queryClient, queryKey, serializedKey]);

  const refetch = useCallback(async () => {
    await query.refetch();
  }, [query]);

  /** Explicit refresh repairs the loaded tail too, using newly returned cursors.
   * Passive events still use the bounded head-only refresh. */
  const refreshLoadedPages = useCallback(() => {
    if (!enabled || mountedScope.current !== serializedKey) return Promise.resolve();
    if (loadedRefresh.current?.scope === serializedKey) return loadedRefresh.current.request;
    setHeadError(undefined);
    const record = {
      scope: serializedKey,
      request: queryClient.cancelQueries({ queryKey: listHeadQueryKey(queryKey), exact: true })
        .then(async () => {
          if (mountedScope.current === serializedKey) await query.refetch();
        })
        .finally(() => {
          if (loadedRefresh.current === record) loadedRefresh.current = null;
        }),
    };
    loadedRefresh.current = record;
    return record.request;
  }, [enabled, query, queryClient, queryKey, serializedKey]);

  const invalidate = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey, exact: true });
  }, [queryClient, queryKey]);

  const updateItem = useCallback(
    (key: string, transform: (item: TItem) => TItem | TItem[] | null | undefined) => {
      queryClient.setQueryData<InfiniteData<TPage, TCursor | null>>(queryKey, (current) =>
        updateItemInPages(current, key, transform, getItems, setItems, getItemKey),
      );
    },
    [getItemKey, getItems, queryClient, queryKey, setItems],
  );

  const batchUpdateItems = useCallback(
    (
      keys: ReadonlySet<string>,
      transform: (item: TItem) => TItem | TItem[] | null | undefined,
    ) => {
      queryClient.setQueryData<InfiniteData<TPage, TCursor | null>>(queryKey, (current) =>
        batchUpdateItemsInPages(current, keys, transform, getItems, setItems, getItemKey),
      );
    },
    [getItemKey, getItems, queryClient, queryKey, setItems],
  );

  const removeItems = useCallback(
    (keys: ReadonlySet<string>) => {
      queryClient.setQueryData<InfiniteData<TPage, TCursor | null>>(queryKey, (current) =>
        removeItemsInPages(current, keys, getItems, setItems, getItemKey),
      );
    },
    [getItemKey, getItems, queryClient, queryKey, setItems],
  );

  const prependItem = useCallback(
    (item: TItem) => {
      queryClient.setQueryData<InfiniteData<TPage, TCursor | null>>(queryKey, (current) =>
        prependItemInPages(current, item, getItems, setItems, getItemKey),
      );
    },
    [getItemKey, getItems, queryClient, queryKey, setItems],
  );

  const upsertItem = useCallback(
    (item: TItem) => {
      queryClient.setQueryData<InfiniteData<TPage, TCursor | null>>(queryKey, (current) =>
        upsertItemInPages(current, item, getItems, setItems, getItemKey),
      );
    },
    [getItemKey, getItems, queryClient, queryKey, setItems],
  );

  const restoreItem = useCallback(
    (item: TItem, index: number) => {
      queryClient.setQueryData<InfiniteData<TPage, TCursor | null>>(queryKey, (current) =>
        restoreItemInPages(current, item, index, getItems, setItems, getItemKey),
      );
    },
    [getItemKey, getItems, queryClient, queryKey, setItems],
  );

  return {
    pages,
    items,
    hasNextPage: Boolean(query.hasNextPage),
    isPending: query.isPending,
    isFetching: query.isFetching || headFetching,
    isFetchingNextPage: query.isFetchingNextPage,
    nextPageError: query.isFetchNextPageError ? query.error : null,
    isError: query.isError,
    headError: headError?.scope === serializedKey ? headError.value : null,
    error: query.error ?? (headError?.scope === serializedKey ? headError.value : null),
    fetchNextPage,
    refetch,
    refreshHead,
    refreshLoadedPages,
    invalidate,
    updateItem,
    batchUpdateItems,
    removeItems,
    prependItem,
    upsertItem,
    restoreItem,
  };
}
