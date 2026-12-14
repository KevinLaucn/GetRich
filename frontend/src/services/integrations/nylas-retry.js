export function retryAfterSeconds(value, now = Date.now()) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value);
  const instant = Date.parse(value);
  return Number.isFinite(instant) ? Math.max(0, Math.ceil((instant - now) / 1000)) : 0;
}

export function waitForMailRetry(milliseconds, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener('abort', abort);
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, milliseconds);
    const abort = () => {
      clearTimeout(timer);
      cleanup();
      reject(signal.reason);
    };
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export async function retryMailRead(operation, signal, sleep = waitForMailRetry) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      signal?.throwIfAborted();
      if (error.code !== 'provider_limit' || attempt >= 3) throw error;
      const milliseconds =
        error.retryAfter > 0
          ? error.retryAfter * 1000
          : 1000 * 2 ** attempt + Math.floor(Math.random() * 250);
      await sleep(milliseconds, signal);
    }
  }
}
