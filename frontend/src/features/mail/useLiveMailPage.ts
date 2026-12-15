import { useCallback, useEffect, useRef, useState } from 'react';

export interface LiveMailPageResponse<TItem, K extends string> {
  nextCursor?: string | null;
  refreshing?: boolean;
  source?: string | null;
  [key: string]: unknown;
}

export type FetchLiveMailPage<TItem extends { id: string }, K extends string> = (
  cursor: string | null,
  signal: AbortSignal,
) => Promise<LiveMailPageResponse<TItem, K> & Record<K, TItem[]>>;

export interface LiveMailPageState<TItem extends { id: string }, K extends string> {
  owner?: FetchLiveMailPage<TItem, K>;
  entries: TItem[];
  cursor: string | null;
  pending: boolean;
  error: unknown;
  refreshing: boolean;
  source: string | null;
  pages: number;
}

const maxRefreshPages = 5;

export function useLiveMailPage<TItem extends { id: string }, K extends string>(
  fetchPage: FetchLiveMailPage<TItem, K>,
  collection: K,
) {
  const initialRef = useRef<LiveMailPageState<TItem, K>>({
    entries: [],
    cursor: null,
    pending: true,
    error: null,
    refreshing: false,
    source: null,
    pages: 0,
  });

  const [page, setPage] = useState<LiveMailPageState<TItem, K>>(initialRef.current);
  const request = useRef<AbortController | null>(null);
  const committed = useRef<LiveMailPageState<TItem, K>>(initialRef.current);

  const replace = useCallback((next: LiveMailPageState<TItem, K>) => {
    committed.current = next;
    setPage(next);
  }, []);

  const load = useCallback(
    async (
      cursor: string | null = null,
      { background = false, manual = false }: { background?: boolean; manual?: boolean } = {},
    ) => {
      if ((cursor || background) && request.current) return;
      const current =
        committed.current.owner === fetchPage ? committed.current : initialRef.current;
      if (background && !manual && current.pages > maxRefreshPages) return;
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      if (!background) {
        replace({
          ...(cursor ? current : initialRef.current),
          owner: fetchPage,
          pending: true,
          error: null,
        });
      }
      try {
        let response = await fetchPage(cursor, controller.signal);
        if (controller.signal.aborted) return;
        const next = new Map<string, TItem>(
          (cursor ? current.entries : []).map((item) => [item.id, item]),
        );
        const first = response;
        let pages = cursor ? current.pages + 1 : 1;
        for (const item of response[collection]) next.set(item.id, item);
        while (background && pages < current.pages && response.nextCursor) {
          response = await fetchPage(response.nextCursor, controller.signal);
          if (controller.signal.aborted) return;
          for (const item of response[collection]) next.set(item.id, item);
          pages += 1;
        }
        replace({
          owner: fetchPage,
          entries: [...next.values()],
          cursor: response.nextCursor ?? null,
          pending: false,
          error: null,
          refreshing: first.refreshing === true,
          source: first.source ?? null,
          pages,
        });
      } catch (error: unknown) {
        if (!controller.signal.aborted) {
          if (!background || !current.entries.length) {
            replace({
              ...(cursor || background ? current : initialRef.current),
              owner: fetchPage,
              pending: false,
              error,
              refreshing: false,
            });
          } else if (current.refreshing) {
            replace({ ...current, refreshing: false });
          }
        }
      } finally {
        if (request.current === controller) request.current = null;
      }
    },
    [fetchPage, collection, replace],
  );

  const refresh = useCallback(
    (options?: { manual?: boolean }) => load(null, { ...options, background: true }),
    [load],
  );

  useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, [load]);

  const updateEntry = useCallback(
    (id: string, transform: (item: TItem) => TItem | TItem[] | null | undefined) => {
      const current = committed.current;
      if (current.owner !== fetchPage) return;
      replace({
        ...current,
        entries: current.entries.flatMap((item) =>
          item.id === id ? (transform(item) ?? []) : item,
        ),
      });
    },
    [fetchPage, replace],
  );

  const visible = page.owner === fetchPage ? page : initialRef.current;
  return { ...visible, load, refresh, updateEntry };
}
