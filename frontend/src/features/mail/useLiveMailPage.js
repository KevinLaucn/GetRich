import { useCallback, useEffect, useRef, useState } from 'react';

const initial = { entries: [], cursor: null, pending: true, error: null };

export function useLiveMailPage(fetchPage, collection) {
  const [page, setPage] = useState(initial);
  const request = useRef(null);
  const load = useCallback(
    async (cursor = null) => {
      if (cursor && request.current) return;
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      setPage((previous) => ({ ...(cursor ? previous : initial), pending: true, error: null }));
      try {
        const response = await fetchPage(cursor, controller.signal);
        if (!controller.signal.aborted)
          setPage((previous) => {
            const next = cursor ? previous.entries : [];
            const unique = new Map(next.map((item) => [item.id, item]));
            for (const item of response[collection]) unique.set(item.id, item);
            return {
              entries: [...unique.values()],
              cursor: response.nextCursor,
              pending: false,
              error: null,
            };
          });
      } catch (error) {
        if (!controller.signal.aborted)
          setPage((previous) => ({ ...previous, pending: false, error }));
      } finally {
        if (request.current === controller) request.current = null;
      }
    },
    [fetchPage, collection],
  );
  useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, [load]);
  return { ...page, load };
}
