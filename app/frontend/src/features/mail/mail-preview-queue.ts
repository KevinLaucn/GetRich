function createMailImageQueue(parallelism: number) {
  const waiting: Array<{ start: () => void; primary: boolean }> = [];
  let active = 0;

  function runNext() {
    while (active < parallelism && waiting.length > 0) {
      const primary = waiting.findIndex((entry) => entry.primary);
      waiting.splice(primary < 0 ? 0 : primary, 1)[0]?.start();
    }
  }

  return function enqueue<T>(signal: AbortSignal, read: () => Promise<T>, primary = false): Promise<T> {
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
      waiting.push({ start, primary });
      runNext();
    });
  };
}

// Inline and attachment previews share a budget. Optional contact pictures
// have separate slots so slow avatars cannot delay images in the reader.
const queueReaderImage = createMailImageQueue(2);
export const queueMailPreview = <T>(signal: AbortSignal, read: () => Promise<T>) =>
  queueReaderImage(signal, read);
export const queueMailInlineImage = <T>(signal: AbortSignal, read: () => Promise<T>) =>
  queueReaderImage(signal, read, true);
export const queueMailContactPicture = createMailImageQueue(2);
