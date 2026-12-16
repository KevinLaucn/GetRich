import { useCallback, useEffect, useMemo, useRef } from 'react';
import {
  useInfiniteQuery,
  useQueryClient,
  type InfiniteData,
} from '@tanstack/react-query';
import {
  LIST_DEFAULTS,
  batchUpdateItemsInPages,
  flattenPages,
  mergeHeadPageIntoInfiniteData,
  prependItemInPages,
  removeItemsInPages,
  restoreItemInPages,
  updateItemInPages,
  upsertItemInPages,
} from '@/lib/list';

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
    refetchOnMount: false,
    refetchOnWindowFocus,
  });

  const serializedKey = useMemo(() => JSON.stringify(queryKey), [queryKey]);
  const headRevalidatingKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const state = queryClient.getQueryState<InfiniteData<TPage, TCursor | null>>(queryKey);
    const existingPages = state?.data?.pages ?? [];
    if (!existingPages.length) return;
    const isStale =
      state?.isInvalidated === true ||
      Date.now() - (state?.dataUpdatedAt ?? 0) >= staleTime;
    if (!isStale || query.isFetching) return;
    if (headRevalidatingKeyRef.current === serializedKey) return;

    const controller = new AbortController();
    headRevalidatingKeyRef.current = serializedKey;
    void queryFn({ pageParam: null, signal: controller.signal })
      .then((freshFirstPage) => {
        if (controller.signal.aborted) return;
        queryClient.setQueryData<InfiniteData<TPage, TCursor | null>>(queryKey, (current) =>
          mergeHeadPageIntoInfiniteData(
            current,
            freshFirstPage,
            getItems,
            setItems,
            getItemKey,
            getNextPageParam,
          ),
        );
      })
      .catch(() => {
        // Keep existing cached pages when background head revalidation fails
      })
      .finally(() => {
        if (headRevalidatingKeyRef.current === serializedKey) {
          headRevalidatingKeyRef.current = null;
        }
      });

    return () => {
      controller.abort();
      if (headRevalidatingKeyRef.current === serializedKey) {
        headRevalidatingKeyRef.current = null;
      }
    };
  }, [
    enabled,
    getItemKey,
    getItems,
    getNextPageParam,
    query.isFetching,
    queryClient,
    queryFn,
    queryKey,
    serializedKey,
    setItems,
    staleTime,
  ]);

  const pages = query.data?.pages ?? [];
  const items = useMemo(
    () => flattenPages(pages, getItems, getItemKey),
    [getItemKey, getItems, pages],
  );

  const fetchNextPage = useCallback(async () => {
    if (!query.hasNextPage || query.isFetchingNextPage) return;
    await query.fetchNextPage();
  }, [query]);

  const refetch = useCallback(async () => {
    await query.refetch();
  }, [query]);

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
    isFetching: query.isFetching,
    isFetchingNextPage: query.isFetchingNextPage,
    isError: query.isError,
    error: query.error ?? null,
    fetchNextPage,
    refetch,
    invalidate,
    updateItem,
    batchUpdateItems,
    removeItems,
    prependItem,
    upsertItem,
    restoreItem,
  };
}
