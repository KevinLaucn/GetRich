import { getActiveCacheScopeKey } from '@/lib/query-client';
import {
  requestApi,
  type NotificationClient,
  type NotificationWaitResponse,
  type PushAckResponse,
  type WorkspaceNotificationPayload,
} from './http-client';

// A wait response is only an offer. A positive, session-bound claim is the
// sole authority to display or play a sound, even when no SW is installed.
export async function claimNotification(receipt: string, accept: boolean, signal: AbortSignal) {
  const { response, data } = await requestApi<PushAckResponse>('notificationClaim', {
    signal, payload: { receipt, accept },
  });
  return accept && response.ok && data?.accepted === true;
}

export function waitForNotifications(
  surface: NotificationClient,
  onOffer: (event: WorkspaceNotificationPayload, surface: NotificationClient) => Promise<void>,
  onLegacy: () => void,
): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let backoff = 1000;
  async function poll() {
    if (signal.aborted) return;
    const started = Date.now();
    try {
      const { response, data } = await requestApi<NotificationWaitResponse>('notificationWait', {
        payload: { surface, timeZone }, signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
      });
      if (signal.aborted) return;
      // The shared HTTP layer already asks AppEntry to verify a rejected
      // session. Never start a second refresh or replay a claim here.
      // A transport failure must never re-enable an independent alert path.
      if (response.status === 404 || response.status === 405) {
        controller.abort();
        return onLegacy();
      }
      if (!response.ok || !data) throw new Error('Notification wait unavailable');
      backoff = 1000;
      if (data.event) {
        // Keep a receiver available while the previous receipt is in flight.
        void onOffer(data.event, surface).catch(() => {});
      }
      timer = setTimeout(poll, data.event ? 0 : Math.max(0, 1000 - (Date.now() - started)));
    } catch {
      if (signal.aborted) return;
      timer = setTimeout(poll, backoff);
      backoff = Math.min(backoff * 2, 30_000);
    }
  }
  // HTTP/1.1 shares a small connection pool across tabs. Only the background
  // receiver competes for this lock. Focus must bypass a sleeping tab.
  if (surface === 'browser' && navigator.locks) {
    const key = 'getrich:notification-wait:' + getActiveCacheScopeKey();
    void navigator.locks.request(key, { signal }, async () => {
      if (signal.aborted) return;
      const stopped = new Promise<void>(resolve =>
        signal.addEventListener('abort', () => resolve(), { once: true }));
      void poll();
      await stopped;
    }).catch(() => { if (!signal.aborted) void poll(); });
  } else {
    void poll();
  }
  return () => { controller.abort(); clearTimeout(timer); };
}
