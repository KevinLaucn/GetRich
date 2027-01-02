export function createImageQueue(parallelism: number, reserveForSelection = false) {
  const waiting: Array<{ start: () => void; primary: boolean; id?: string }> = [];
  let active = 0;

  function runNext() {
    while (waiting.length > 0) {
      const primary = waiting.findIndex((entry) => entry.primary);
      // A running desktop IPC can outlive cancellation. Keep it counted.
      if (active >= parallelism + Number(reserveForSelection && primary >= 0)) return;
      waiting.splice(primary < 0 ? 0 : primary, 1)[0]?.start();
    }
  }

  function enqueue<T>(signal: AbortSignal, read: () => Promise<T>, primary = false, id?: string): Promise<T> {
    return new Promise((resolve, reject) => {
      const abort = () => {
        const index = waiting.findIndex((entry) => entry.start === start);
        if (index >= 0) waiting.splice(index, 1);
        reject(signal.reason);
      };
      const start = () => {
        signal.removeEventListener('abort', abort);
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        ++active;
        void Promise.resolve().then(() => {
          signal.throwIfAborted();
          return read();
        }).then(resolve, reject).finally(() => {
          --active;
          runNext();
        });
      };
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener('abort', abort, { once: true });
      waiting.push({ start, primary, id });
      runNext();
    });
  }

  return Object.assign(enqueue, {
    select(id: string | null) {
      for (const entry of waiting) entry.primary = entry.id === id;
      runNext();
    },
  });
}
