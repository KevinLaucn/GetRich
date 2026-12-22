import type { InfiniteData, QueryClient } from '@tanstack/react-query';
import { mergeHeadPageIntoInfiniteData } from './cache.ts';

export const listHeadQueryKey = (queryKey: readonly unknown[]) => ['list-head-refresh', queryKey] as const;

interface ListHeadRefresh<TPage, TItem, TCursor> {
  queryClient: QueryClient;
  queryKey: readonly unknown[];
  read: (signal: AbortSignal) => Promise<TPage>;
  getItems: (page: TPage) => readonly TItem[];
  setItems: (page: TPage, items: TItem[]) => TPage;
  getItemKey: (item: TItem) => string;
  getNextPageParam: (page: TPage) => TCursor | undefined | null;
}

/** Join one foreground head read without replaying tail requests. A concurrently
 * changed list or a cleared scope beats a late head result. */
export async function refreshInfiniteListHead<TPage, TItem, TCursor>({
  queryClient, queryKey, read, getItems, setItems, getItemKey, getNextPageParam,
}: ListHeadRefresh<TPage, TItem, TCursor>): Promise<void> {
  type Pages = InfiniteData<TPage, TCursor | null>;
  const cache = queryClient.getQueryCache();
  const target = cache.find<Pages>({ queryKey, exact: true });
  if (!target) return;
  if (target.state.fetchStatus !== 'idle') {
    await target.promise?.catch(() => undefined);
  }
  if (cache.find({ queryKey, exact: true }) !== target) return;
  const previous = target.state.data;
  if (!previous?.pages.length) {
    await queryClient.refetchQueries({ queryKey, exact: true }, { cancelRefetch: false, throwOnError: true });
    return;
  }
  const head = await queryClient.fetchQuery({
    queryKey: listHeadQueryKey(queryKey),
    queryFn: ({ signal }) => read(signal),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  if (cache.find({ queryKey, exact: true }) !== target ||
      target.state.data !== previous || target.state.fetchStatus !== 'idle') return;
  queryClient.setQueryData<Pages>(
    queryKey, mergeHeadPageIntoInfiniteData(previous, head, getItems, setItems, getItemKey, getNextPageParam),
  );
}

type ActiveHeadReader = () => Promise<void>;
const activeHeads = new WeakMap<QueryClient, Map<string, Set<ActiveHeadReader>>>();

export function registerActiveListHead(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  read: ActiveHeadReader,
): () => void {
  const key = JSON.stringify(queryKey);
  const registry = activeHeads.get(queryClient) ?? new Map<string, Set<ActiveHeadReader>>();
  activeHeads.set(queryClient, registry);
  const readers = registry.get(key) ?? new Set<ActiveHeadReader>();
  registry.set(key, readers);
  readers.add(read);
  return () => {
    readers.delete(read);
    if (readers.size === 0) registry.delete(key);
  };
}

/** Passive data events must not replay all pages of an already-open list.
 * Inactive views stay cached and revalidate their head when opened. */
export async function invalidatePagedListHeads(
  queryClient: QueryClient,
  queryKeyPrefix: readonly unknown[],
): Promise<void> {
  await queryClient.invalidateQueries({ queryKey: queryKeyPrefix, refetchType: 'none' });
  const registry = activeHeads.get(queryClient);
  const active = queryClient.getQueryCache().findAll({ queryKey: queryKeyPrefix, type: 'active' });
  await Promise.all(active.map(({ queryKey }) => {
    const reader = registry?.get(JSON.stringify(queryKey))?.values().next().value;
    return reader
      ? reader()
      : queryClient.refetchQueries({ queryKey, exact: true, type: 'active' }, { cancelRefetch: false });
  }));
}
