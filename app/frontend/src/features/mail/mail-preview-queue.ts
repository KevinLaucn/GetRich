// Mail reading can reveal many messages/tiles together. Share a small budget
// across inline and attachment previews instead of making visibility a fan-out.
const previewParallelism = 2;
const waiting: Array<() => void> = [];
let active = 0;

function runNext() {
  while (active < previewParallelism && waiting.length > 0) waiting.shift()?.();
}

export function queueMailPreview<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      const index = waiting.indexOf(start);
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
      void Promise.resolve().then(read).then(resolve, reject).finally(() => {
        --active;
        runNext();
      });
    };
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    waiting.push(start);
    runNext();
  });
}
