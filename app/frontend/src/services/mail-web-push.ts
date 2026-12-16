import {
  requestApi,
  watchMailStream,
  watchNotificationStream,
  type ApiRouteId, type PushStatusResponse, type PushTestResponse,
} from './http-client.ts';
import { usesLocalAccountApi } from './auth/account-session.ts';

export type MailPushTestOutcome = 'displayed' | 'display_failed' | 'not_received' | 'quiet' | 'empty';

interface MailPushTestMessage {
  type?: string;
  testId?: string;
  outcome?: string;
}

const worker = '/mail-push-sw.js';

export function supportsMailPush(): boolean {
  return (
    usesLocalAccountApi &&
    window.isSecureContext &&
    'serviceWorker' in navigator &&
    'PushManager' in window
  );
}

async function request<T>(id: ApiRouteId, payload?: unknown): Promise<T | null> {
  const { response, data } = await requestApi<T>(id, { payload });
  if (id === 'pushStatus' && response.status === 404) return null;
  if (!response.ok) throw new Error('Mail Push is unavailable');
  return data ?? null;
}

const keyBytes = (value: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};
const matchesKey = (subscription: PushSubscription, key: Uint8Array<ArrayBuffer>): boolean =>
  subscription.options.applicationServerKey !== null &&
  String(new Uint8Array(subscription.options.applicationServerKey)) === String(key);
const registration = (): Promise<ServiceWorkerRegistration | undefined> =>
  navigator.serviceWorker.getRegistration(new URL('/app/', location.origin));

async function status(): Promise<PushStatusResponse | null> {
  if (!supportsMailPush()) return null;
  return request<PushStatusResponse>('pushStatus');
}

export async function mailPushAvailable(): Promise<boolean> {
  return Boolean((await status())?.publicKey);
}

export async function prepareMailPush(): Promise<ServiceWorkerRegistration | null> {
  if (!(await mailPushAvailable())) return null;
  return navigator.serviceWorker.register(worker, { scope: '/app/' });
}

export async function activeMailPush(): Promise<boolean> {
  if (!supportsMailPush() || Notification.permission !== 'granted') return false;
  try {
    const subscription = await (await registration())?.pushManager.getSubscription();
    if (!subscription) return false;
    const data = await status();
    if (!data?.endpointHash || !data.publicKey || !matchesKey(subscription, keyBytes(data.publicKey))) {
      return false;
    }
    const hash = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(new URL(subscription.endpoint).href),
    );
    return (
      Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('') ===
      data.endpointHash
    );
  } catch {
    return false;
  }
}

export async function subscribeMailPush(): Promise<boolean> {
  const config = await status();
  if (!config?.publicKey) return false;
  const reg = (await registration()) ?? (await prepareMailPush());
  if (!reg) return false;
  const key = keyBytes(config.publicKey);
  let subscription = await reg.pushManager.getSubscription();
  if (subscription && !matchesKey(subscription, key)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  let created = false;
  if (!subscription) {
    subscription = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: key,
    });
    created = true;
  }
  try {
    await request('pushSubscribe', {
      subscription: subscription.toJSON(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    });
  } catch (error) {
    if (created) await subscription.unsubscribe().catch(() => {});
    throw error;
  }
  window.dispatchEvent(new Event(mailPushChange));
  return true;
}

export async function disableMailPush(): Promise<void> {
  if (!supportsMailPush()) return;
  // Revoke on the server even when this browser has already lost its subscription.
  if (await mailPushAvailable()) await request('pushDelete');
  await (await (await registration())?.pushManager.getSubscription())?.unsubscribe();
  window.dispatchEvent(new Event(mailPushChange));
}

export async function testMailPush(): Promise<MailPushTestOutcome> {
  const testId = crypto.randomUUID();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let listener: ((event: MessageEvent<MailPushTestMessage>) => void) | undefined;
  const delivered = new Promise<MailPushTestOutcome>((resolve) => {
    listener = ({ source, data }) => {
      const sourceUrl = source instanceof ServiceWorker ? source.scriptURL : undefined;
      if (
        sourceUrl !== new URL(worker, location.origin).href ||
        data?.type !== 'mail-push-test-result' ||
        data.testId !== testId
      )
        return;
      resolve(data.outcome === 'displayed' ? 'displayed' : 'display_failed');
    };
    navigator.serviceWorker.addEventListener('message', listener);
  });
  try {
    const response = await request<PushTestResponse>('pushTest', { testId });
    const result = response?.result;
    if (result === 'quiet' || result === 'empty') return result;
    return await Promise.race([
      delivered,
      new Promise<MailPushTestOutcome>((resolve) => {
        timer = setTimeout(() => resolve('not_received'), 12_000);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (listener) navigator.serviceWorker.removeEventListener('message', listener);
  }
}

export const mailPushChange = 'workspace:mail-push-change';
export const mailForegroundLock = 'getrich:mail-foreground';
export const isMailForeground = (): boolean =>
  document.visibilityState === 'visible' && document.hasFocus();

export const watchForegroundMail = watchMailStream;
export const watchForegroundNotifications = watchNotificationStream;

export function acknowledgeForegroundMail(
  receipt: string,
): Promise<unknown> {
  return requestApi('pushAck', { keepalive: true, payload: { receipt } }).catch(() => null);
}

// The worker also claims the ID on its Web Push path, covering retries and
// the race where a tab blurs after showing a card but before its receipt arrives.
export async function reserveForegroundMail(
  id: string,
  mode: 'claim' | string = 'claim',
): Promise<boolean | null> {
  try {
    const worker = (await registration())?.active;
    if (!worker) return null;
    return await new Promise<boolean | null>((resolve) => {
      const { port1, port2 } = new MessageChannel();
      const timer = setTimeout(() => finish(null), 750);
      const finish = (value: boolean | null) => {
        clearTimeout(timer);
        port1.close();
        resolve(value);
      };
      port1.onmessage = ({ data }: MessageEvent<unknown>) =>
        finish(typeof data === 'boolean' ? data : null);
      try {
        worker.postMessage({ type: 'mail-alert-' + mode, id }, [port2]);
      } catch {
        finish(null);
      }
    });
  } catch {
    return null;
  }
}
