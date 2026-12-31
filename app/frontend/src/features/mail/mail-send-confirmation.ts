export type MailConfirmationReason = 'pending' | 'unconfirmed' | 'accepted_reconciling' | 'archive_pending' | 'missing' | 'waiting_provider_limit' | 'waiting_database' | 'waiting_auth_retry';
interface Status { state: string; errorCode?: string | null; undoUntil?: string | null }
export interface ReleasedMailIntent { state: 'not_admitted' }

/** Only the protocol-4 durable tombstone proof for this exact intent can
 * release a checkpoint from a successful enqueue response. */
export function isRejectedMailAdmission(response: unknown, requestKey: string): boolean {
  if (!response || typeof response !== 'object') return false;
  const value = response as Record<string, unknown>;
  return value.admissionRejected === true && value.rejectedRequestKey === requestKey &&
    value.sent === false && value.state === 'cancelled' && typeof value.jobId === 'string' &&
    value.jobId.length > 0 && typeof value.errorCode === 'string' && value.errorCode.length > 0;
}

export function isMissingMailIntent(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const value = error as Record<string, unknown>;
  return value.status === 404 && value.code === 'not_found';
}

/** A confirmation observes an existing send job only; it never dispatches
 * email, even after an unknown outcome, reload or network failure. */
export function createMailConfirmation<T extends Status>({
  read, signal, current, online = () => navigator.onLine, now = Date.now,
  wait: injectedWait, releaseMissing, scheduled = false,
}: {
  read: () => Promise<T>;
  signal: AbortSignal;
  current: () => boolean;
  online?: () => boolean;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  /** Atomically tombstone the original intent, never dispatch an email. */
  releaseMissing?: () => Promise<boolean>;
  scheduled?: boolean;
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
  async function run(onBackground: (reason: MailConfirmationReason) => void, startBackground = false): Promise<T | ReleasedMailIntent | null> {
    const deadline = now() + 90_000;
    let background = startBackground;
    let delay = 700;
    let archivePendingAt: number | null = null;
    let missingCount = 0;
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
            missingCount = 0;
            if (status.state === 'sent') {
              if (status.errorCode !== 'mail_sent_archive_pending') return status;
              archivePendingAt ??= now();
              reason = 'archive_pending';
              if (now() - archivePendingAt >= 20_000) background = true;
            } else if (status.state === 'cancelled' || status.state === 'failed') {
              return status;
            } else if (status.state === 'unconfirmed') {
              // Terminal evidence is a completed read-only check, not a
              // send success or a release of the original draft checkpoint.
              if (status.errorCode === 'send_accepted_unconfirmed' || status.errorCode === 'send_unconfirmed') return status;
              background = true;
              reason = status.errorCode === 'send_accepted_reconciling' ? 'accepted_reconciling' : 'unconfirmed';
            } else if (status.state === 'pending') {
              // A lost admission response or a concurrent reschedule can
              // still be a future reservation. Return to the grouped watcher.
              if (scheduled && status.undoUntil && Date.parse(status.undoUntil) > now()) return status;
              const retry = status.errorCode === 'provider_limit' ? 'waiting_provider_limit'
                : status.errorCode === 'database_unavailable' ? 'waiting_database'
                : status.errorCode === 'provider_auth_retry' ? 'waiting_auth_retry' : undefined;
              reason = retry ?? 'pending';
              if (retry) background = true;
            }
          } catch (error) {
            if (signal.aborted || !current()) return null;
            missingCount = isMissingMailIntent(error) ? missingCount + 1 : 0;
            if (missingCount >= 3) {
              // 404 alone proves nothing. The server must fence this key
              // atomically against a racing or delayed enqueue. Bounded retries
              // prevent an expired/unknown key from polling forever.
              let released = false;
              try { released = await releaseMissing?.() === true; } catch { /* still unknown */ }
              if (signal.aborted || !current()) return null;
              if (released) return { state: 'not_admitted' };
              background = true;
              reason = 'missing';
              announce();
              return null;
            }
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
