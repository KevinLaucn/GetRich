import {
  requestApi,
  watchMailStream,
  watchNotificationStream,
  type ApiRouteId, type PushStatusResponse, type PushTestResponse,
} from './http-client.ts';
import { usesWebAccountApi } from './auth/account-session.ts';
import { getMemoryCacheScope } from '../lib/query-client.ts';

export type MailPushTestOutcome = 'displayed' | 'display_failed' | 'not_received' | 'quiet' | 'empty';

interface MailPushTestMessage {
  type?: string;
  testId?: string;
  outcome?: string;
}

const worker = '/mail-push-sw.js';
const scopePath = '/app/';
let binding: { scope: string; value: string } | undefined;

export function supportsMailPush(): boolean {
  return (
    usesWebAccountApi &&
    window.isSecureContext &&
    typeof Notification !== 'undefined' &&
    Boolean(navigator.serviceWorker) &&
    Boolean(window.PushManager)
  );
}

async function request<T>(id: ApiRouteId, payload?: unknown): Promise<T | null> {
  const scope = getMemoryCacheScope();
  const { response, data } = await requestApi<T>(id, { payload });
  if (id === 'pushStatus' && scope === getMemoryCacheScope()) {
    const value = response.headers.get('X-GetRich-Push-Binding');
    binding = response.ok && value && /^[a-f0-9]{64}$/.test(value) ? { scope, value } : undefined;
  }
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
function isOurWorker(reg: ServiceWorkerRegistration | undefined) {
  return reg?.scope === new URL(scopePath, location.origin).href &&
    reg.active?.scriptURL === new URL(worker, location.origin).href && reg.active.state === 'activated';
}

// getRegistration(url) can return a parent scope. Never use its push manager
// or send notification receipts to another application on the same origin.
async function registration(): Promise<ServiceWorkerRegistration | undefined> {
  const reg = await navigator.serviceWorker.getRegistration(new URL(scopePath, location.origin));
  return isOurWorker(reg) ? reg : undefined;
}

async function installWorker(): Promise<ServiceWorkerRegistration | null> {
  const reg = await navigator.serviceWorker.register(worker, { scope: scopePath, updateViaCache: 'none' });
  const pending = reg.installing ?? reg.waiting ?? reg.active;
  if (pending && pending.state !== 'activated' && pending.state !== 'redundant') {
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timeout);
        pending.removeEventListener('statechange', changed);
        resolve();
      };
      const changed = () => {
        if (pending.state === 'activated' || pending.state === 'redundant') finish();
      };
      const timeout = setTimeout(finish, 10_000);
      pending.addEventListener('statechange', changed);
      changed();
    });
  }
  return isOurWorker(reg) ? reg : null;
}

const expired = (subscription: PushSubscription) =>
  subscription.expirationTime != null && subscription.expirationTime <= Date.now();

async function status(): Promise<PushStatusResponse | null> {
  if (!supportsMailPush()) return null;
  return request<PushStatusResponse>('pushStatus');
}

export async function mailPushAvailable(): Promise<boolean> {
  return Boolean((await status())?.publicKey);
}

export async function prepareMailPush(): Promise<ServiceWorkerRegistration | null> {
  const scope = getMemoryCacheScope();
  if (!(await mailPushAvailable()) || scope !== getMemoryCacheScope()) return null;
  const reg = await installWorker();
  return scope === getMemoryCacheScope() ? reg : null;
}

export async function activeMailPush(): Promise<boolean> {
  if (!supportsMailPush() || Notification.permission !== 'granted') return false;
  const scope = getMemoryCacheScope();
  try {
    const subscription = await (await registration())?.pushManager.getSubscription();
    if (!subscription || expired(subscription) || scope !== getMemoryCacheScope()) return false;
    const data = await status();
    if (!data?.endpointHash || !data.publicKey || !matchesKey(subscription, keyBytes(data.publicKey))) {
      return false;
    }
    const hash = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(new URL(subscription.endpoint).href),
    );
    return scope === getMemoryCacheScope() && (
      Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('') ===
      data.endpointHash
    );
  } catch {
    return false;
  }
}

export async function subscribeMailPush(): Promise<boolean> {
  const scope = getMemoryCacheScope();
  const current = () => scope === getMemoryCacheScope() && Notification.permission === 'granted';
  if (!supportsMailPush() || !current()) return false;
  const config = await status();
  if (!config?.publicKey || !current()) return false;
  const reg = (await registration()) ?? (await installWorker());
  if (!reg || !current()) return false;
  const key = keyBytes(config.publicKey);
  let subscription = await reg.pushManager.getSubscription();
  if (!current()) return false;
  if (subscription && (expired(subscription) || !matchesKey(subscription, key))) {
    await subscription.unsubscribe();
    if (!current()) return false;
    subscription = null;
  }
  let created = false;
  if (!subscription) {
    subscription = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: key,
    });
    if (!current()) return false;
    created = true;
  }
  try {
    await request('pushSubscribe', {
      subscription: subscription.toJSON(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    });
  } catch (error) {
    if (created && current()) await subscription.unsubscribe().catch(() => {});
    throw error;
  }
  if (!current()) return false;
  window.dispatchEvent(new Event(mailPushChange));
  return true;
}

export async function disableMailPush(): Promise<void> {
  if (!supportsMailPush()) return;
  const scope = getMemoryCacheScope();
  // Revoke on the server even when this browser has already lost its subscription.
  if (await mailPushAvailable() && scope === getMemoryCacheScope()) await request('pushDelete');
  if (scope !== getMemoryCacheScope()) return;
  binding = undefined;
  const subscription = await (await registration())?.pushManager.getSubscription();
  if (scope !== getMemoryCacheScope()) return;
  await subscription?.unsubscribe();
  if (scope !== getMemoryCacheScope()) return;
  window.dispatchEvent(new Event(mailPushChange));
}

export async function testMailPush(): Promise<MailPushTestOutcome> {
  if (!supportsMailPush() || Notification.permission !== 'granted') return 'display_failed';
  const scope = getMemoryCacheScope();
  const active = (await registration())?.active;
  if (!active || scope !== getMemoryCacheScope()) return 'not_received';
  const testId = crypto.randomUUID();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let listener: ((event: MessageEvent<MailPushTestMessage>) => void) | undefined;
  const delivered = new Promise<MailPushTestOutcome>((resolve) => {
    listener = ({ source, data }) => {
      if (
        source !== active ||
        data?.type !== 'mail-push-test-result' ||
        data.testId !== testId
      )
        return;
      if (scope !== getMemoryCacheScope()) return resolve('not_received');
      resolve(data.outcome === 'displayed' ? 'displayed' : 'display_failed');
    };
    navigator.serviceWorker.addEventListener('message', listener);
  });
  try {
    const response = await request<PushTestResponse>('pushTest', { testId });
    if (scope !== getMemoryCacheScope()) return 'not_received';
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
  const scope = getMemoryCacheScope();
  try {
    const worker = (await registration())?.active;
    if (!worker || scope !== getMemoryCacheScope()) return null;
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
        worker.postMessage({
          type: 'mail-alert-' + mode, id,
          binding: binding?.scope === scope ? binding.value : undefined,
        }, [port2]);
      } catch {
        finish(null);
      }
    });
  } catch {
    return null;
  }
}
