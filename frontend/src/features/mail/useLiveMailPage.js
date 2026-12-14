import { useCallback, useEffect, useRef, useState } from 'react';

const initial = {
  entries: [], cursor: null, pending: true, error: null, refreshing: false, source: null, pages: 0,
};
const maxRefreshPages = 5;

export function useLiveMailPage(fetchPage, collection) {
  const [page, setPage] = useState(initial);
  const request = useRef(null);
  const committed = useRef(initial);

  const replace = useCallback((next) => {
    committed.current = next;
    setPage(next);
  }, []);
  const load = useCallback(
    async (cursor = null, { background = false, manual = false } = {}) => {
      if ((cursor || background) && request.current) return;
      const current = committed.current.owner === fetchPage ? committed.current : initial;
      // Do not replay an unbounded number of pages during an automatic refresh.
      if (background && !manual && current.pages > maxRefreshPages) return;
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      if (!background) replace({ ...(cursor ? current : initial), owner: fetchPage, pending: true, error: null });
      try {
        let response = await fetchPage(cursor, controller.signal);
        if (controller.signal.aborted) return;
        const next = new Map((cursor ? current.entries : []).map((item) => [item.id, item]));
        const first = response;
        let pages = cursor ? current.pages + 1 : 1;
        for (const item of response[collection]) next.set(item.id, item);
        // Keep the already-loaded range when switching to the archive or when
        // delta sync finishes, without mixing archive/provider cursors.
        while (background && pages < current.pages && response.nextCursor) {
          response = await fetchPage(response.nextCursor, controller.signal);
          if (controller.signal.aborted) return;
          for (const item of response[collection]) next.set(item.id, item);
          pages += 1;
        }
        replace({
          owner: fetchPage, entries: [...next.values()], cursor: response.nextCursor,
          pending: false, error: null, refreshing: first.refreshing === true,
          source: first.source ?? null, pages,
        });
      } catch (error) {
        if (!controller.signal.aborted) {
          // In an automatic refresh a transient error never hides a usable page.
          if (!background || !current.entries.length) {
            replace({ ...(cursor || background ? current : initial), owner: fetchPage, pending: false, error, refreshing: false });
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
  const refresh = useCallback((options) => load(null, { ...options, background: true }), [load]);
  useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, [load]);
  const updateEntry = useCallback((id, transform) => {
    const current = committed.current;
    if (current.owner !== fetchPage) return;
    replace({ ...current, entries: current.entries.flatMap(
      (item) => item.id === id ? (transform(item) ?? []) : item,
    ) });
  }, [fetchPage, replace]);
  return { ...(page.owner === fetchPage ? page : initial), load, refresh, updateEntry };
}
