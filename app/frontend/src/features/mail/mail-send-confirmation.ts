export type MailConfirmationReason = 'pending' | 'unconfirmed' | 'archive_pending';
interface Status { state: string; errorCode?: string | null }

/** A confirmation observes an existing send job only; it never dispatches
 * email, even after an unknown outcome, reload or network failure. */
export function createMailConfirmation<T extends Status>({
  read, signal, current, online = () => navigator.onLine, now = Date.now,
  wait: injectedWait,
}: {
  read: () => Promise<T>;
  signal: AbortSignal;
  current: () => boolean;
  online?: () => boolean;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}) {
  let releaseWait: (() => void) | undefined;
  const wake = () => releaseWait?.();
  const wait = injectedWait ?? ((ms: number) => new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      releaseWait = undefined;
      resolve();
    };
    const timer = setTimeout(finish, ms);
    releaseWait = finish;
    signal.addEventListener('abort', finish, { once: true });
  }));
  async function run(onBackground: (reason: MailConfirmationReason) => void, startBackground = false): Promise<T | null> {
    const deadline = now() + 90_000;
    let background = startBackground;
    let delay = 700;
    let archivePendingAt: number | null = null;
    let reason: MailConfirmationReason = 'pending';
    let reported: MailConfirmationReason | undefined;
    const announce = () => {
      if (background && reason !== reported && !signal.aborted && current()) {
        reported = reason;
        onBackground(reason);
      }
    };
    if (typeof window !== 'undefined') window.addEventListener('online', wake);
    try {
      while (!signal.aborted && current()) {
        if (now() >= deadline) background = true;
        announce();
        if (online()) {
          try {
            const status = await read();
            if (signal.aborted || !current()) return null;
            delay = 700;
            if (status.state === 'sent') {
              if (status.errorCode !== 'mail_sent_archive_pending') return status;
              archivePendingAt ??= now();
              reason = 'archive_pending';
              if (now() - archivePendingAt >= 20_000) background = true;
            } else if (status.state === 'cancelled' || status.state === 'failed') {
              return status;
            } else if (status.state === 'unconfirmed') {
              background = true;
              reason = 'unconfirmed';
            }
          } catch {
            if (signal.aborted || !current()) return null;
            delay = Math.min(delay * 2, 5_000);
          }
          if (now() >= deadline) background = true;
          announce();
        }
        await wait(background ? 30_000 : online() ? delay : 5_000);
      }
      return null;
    } finally {
      if (typeof window !== 'undefined') window.removeEventListener('online', wake);
      wake();
    }
  }
  return { run, wake };
}
