import { requestApi, watchMailStream } from './http-client.js';
import { usesLocalAccountApi } from './auth/account-session.js';

const worker = '/mail-push-sw.js';

export function supportsMailPush() {
  return (
    usesLocalAccountApi &&
    window.isSecureContext &&
    'serviceWorker' in navigator &&
    'PushManager' in window
  );
}

async function request(id, payload) {
  const { response, data } = await requestApi(id, { payload });
  if (id === 'pushStatus' && response.status === 404) return null;
  if (!response.ok) throw new Error('Mail Push is unavailable');
  return data;
}

const keyBytes = (value) =>
  Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));
const matchesKey = (subscription, key) =>
  String(new Uint8Array(subscription.options.applicationServerKey)) === String(key);
const registration = () =>
  navigator.serviceWorker.getRegistration(new URL('/app/', location.origin));

async function status() {
  if (!supportsMailPush()) return null;
  return request('pushStatus');
}

export async function mailPushAvailable() {
  return Boolean((await status())?.publicKey);
}

export async function prepareMailPush() {
  if (!(await mailPushAvailable())) return null;
  return navigator.serviceWorker.register(worker, { scope: '/app/' });
}

export async function activeMailPush() {
  if (!supportsMailPush() || Notification.permission !== 'granted') return false;
  try {
    const subscription = await (await registration())?.pushManager.getSubscription();
    if (!subscription) return false;
    const data = await status();
    if (!data?.endpointHash || !matchesKey(subscription, keyBytes(data.publicKey))) return false;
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

export async function subscribeMailPush() {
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

export async function disableMailPush() {
  if (!supportsMailPush()) return;
  // Revoke on the server even when this browser has already lost its subscription.
  if (await mailPushAvailable()) await request('pushDelete');
  await (await (await registration())?.pushManager.getSubscription())?.unsubscribe();
  window.dispatchEvent(new Event(mailPushChange));
}

export async function testMailPush() {
  const testId = crypto.randomUUID();
  let timer;
  let listener;
  const delivered = new Promise((resolve) => {
    listener = ({ source, data }) => {
      if (
        source?.scriptURL !== new URL(worker, location.origin).href ||
        data?.type !== 'mail-push-test-result' ||
        data.testId !== testId
      )
        return;
      resolve(data.outcome === 'displayed' ? 'displayed' : 'display_failed');
    };
    navigator.serviceWorker.addEventListener('message', listener);
  });
  try {
    const { result } = await request('pushTest', { testId });
    if (result === 'quiet' || result === 'empty') return result;
    return await Promise.race([
      delivered,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve('not_received'), 12_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    navigator.serviceWorker.removeEventListener('message', listener);
  }
}

export const mailPushChange = 'workspace:mail-push-change';
export const mailForegroundLock = 'getrich:mail-foreground';
export const isMailForeground = () => document.visibilityState === 'visible' && document.hasFocus();

export const watchForegroundMail = watchMailStream;

export function acknowledgeForegroundMail(receipt) {
  return requestApi('pushAck', { keepalive: true, payload: { receipt } }).catch(() => null);
}

// The worker also claims the ID on its Web Push path, covering retries and
// the race where a tab blurs after showing a card but before its receipt arrives.
export async function reserveForegroundMail(id, mode = 'claim') {
  try {
    const worker = (await registration())?.active;
    if (!worker) return null;
    return await new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      const timer = setTimeout(() => finish(null), 750);
      const finish = (value) => {
        clearTimeout(timer);
        port1.close();
        resolve(value);
      };
      port1.onmessage = ({ data }) => finish(typeof data === 'boolean' ? data : null);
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
