/** The cache convergence queue must yield even if a transport ignores abort.
 * Callers fence writes with the signal as well as their authenticated scope. */
export async function settleMailMutationViews<T>(
  views: readonly T[],
  controller: AbortController,
  refresh: (view: T, signal: AbortSignal) => Promise<void>,
  budgetMs = 5_000,
): Promise<PromiseSettledResult<void>[]> {
  if (views.length === 0) return [];
  const { signal } = controller;
  let onAbort: (() => void) | undefined;
  const abort = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  const timer = setTimeout(() => controller.abort(new DOMException('Mail view refresh deadline', 'TimeoutError')), budgetMs);
  try {
    return await Promise.allSettled(views.map(view => Promise.race([
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return refresh(view, signal);
      }),
      abort,
    ])));
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}
