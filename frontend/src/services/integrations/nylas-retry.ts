export interface MailRetryErrorLike {
  code?: unknown;
  retryAfter?: unknown;
}

export function retryAfterSeconds(value: string | null | undefined, now: number = Date.now()): number {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value);
  const instant = Date.parse(value);
  return Number.isFinite(instant) ? Math.max(0, Math.ceil((instant - now) / 1000)) : 0;
}

export function waitForMailRetry(milliseconds: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener('abort', abort);
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, milliseconds);
    const abort = () => {
      clearTimeout(timer);
      cleanup();
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export async function retryMailRead<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
  sleep: (milliseconds: number, signal?: AbortSignal) => Promise<void> = waitForMailRetry,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      signal?.throwIfAborted();
      const err = error && typeof error === 'object' ? (error as MailRetryErrorLike) : null;
      if (err?.code !== 'provider_limit' || attempt >= 3) throw error;
      const retryAfter = typeof err.retryAfter === 'number' ? err.retryAfter : 0;
      const milliseconds =
        retryAfter > 0
          ? retryAfter * 1000
          : 1000 * 2 ** attempt + Math.floor(Math.random() * 250);
      await sleep(milliseconds, signal);
    }
  }
}
