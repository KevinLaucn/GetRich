/** A short shared window joins due reads without changing each mailbox's
 * independent polling clock. All requests belong to one renderer scope. */
export function createMailSyncMicrobatch<T>(options: {
  read: (ids: readonly string[], signal: AbortSignal) => Promise<ReadonlyMap<string, PromiseSettledResult<T>>>;
  delayMs?: number;
  limit?: number;
}) {
  type Waiter = { finish: (result: PromiseSettledResult<T>) => void };
  const pending = new Map<string, Set<Waiter>>();
  const active = new Map<AbortController, ReadonlyArray<readonly [string, Set<Waiter>]>>();
  const live = new Set<Waiter>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const limit = Math.max(1, Math.min(16, options.limit ?? 16));
  const aborted = () => new DOMException('Mailbox status request cancelled.', 'AbortError');
  const flush = () => {
    timer = undefined;
    if (disposed) return;
    const requests = [...pending.entries()];
    pending.clear();
    for (let start = 0; start < requests.length; start += limit) {
      const group = requests.slice(start, start + limit);
      const controller = new AbortController();
      active.set(controller, group);
      void options.read(group.map(([id]) => id), controller.signal).then(
        (results) => {
          for (const [id, waiters] of group) {
            const result = results.get(id) ?? {
              status: 'rejected' as const,
              reason: Error('Missing mailbox status result.'),
            };
            for (const waiter of waiters) waiter.finish(result);
          }
        },
        (reason: unknown) => {
          for (const [, waiters] of group) {
            for (const waiter of waiters) waiter.finish({ status: 'rejected', reason });
          }
        },
      ).finally(() => active.delete(controller));
    }
  };
  const read = (id: string, signal: AbortSignal): Promise<T> => {
    if (disposed || signal.aborted) return Promise.reject(signal.reason ?? aborted());
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { finish(result) {
        if (!live.delete(waiter)) return;
        signal.removeEventListener('abort', onAbort);
        if (result.status === 'fulfilled') resolve(result.value);
        else reject(result.reason);
      } };
      const onAbort = () => {
        if (pending.get(id)?.delete(waiter) && !pending.get(id)?.size) pending.delete(id);
        waiter.finish({ status: 'rejected', reason: signal.reason ?? aborted() });
        for (const [controller, sent] of active) {
          if (!sent.some(([, waiters]) => [...waiters].some((item) => live.has(item)))) controller.abort();
        }
        if (!pending.size && timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
      };
      live.add(waiter);
      const group = pending.get(id) ?? new Set<Waiter>();
      group.add(waiter);
      pending.set(id, group);
      signal.addEventListener('abort', onAbort, { once: true });
      if (timer === undefined) timer = setTimeout(flush, options.delayMs ?? 20);
    });
  };
  const dispose = () => {
    disposed = true;
    clearTimeout(timer);
    timer = undefined;
    pending.clear();
    for (const controller of active.keys()) controller.abort();
    for (const waiter of live) waiter.finish({ status: 'rejected', reason: aborted() });
  };
  return { read, dispose };
}
