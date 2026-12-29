import { navigateTo } from '@/lib/browser-navigation';
import { desktopPlatform, isDesktopRuntime } from '@/lib/platform';
import { browserNotificationState, showBrowserNotification, type NotificationProfileLike } from './browser-notifications';
import type { NotificationClient } from './http-client';
import { isMailForeground } from './mail-web-push';

type SystemNotice = Pick<Parameters<typeof desktopPlatform.notifyNative>[0], 'eventId' | 'title' | 'body' | 'path'>;

// One lifetime per signed-in workspace. Both the claim and compatibility
// transports share the same focus checks, click ownership and failure policy.
export function createNotificationOutput(current: () => boolean, latest: { readonly current: NotificationProfileLike }) {
  const routes = new Map<string, string>();
  const stopClicks = isDesktopRuntime() && desktopPlatform.onNotificationClick(id => {
    const path = routes.get(id);
    if (!current() || !path) return;
    routes.delete(id);
    navigateTo(path);
  });

  const surface = (): NotificationClient | undefined => {
    if (isMailForeground()) return 'foreground';
    if (!latest.current.browserNotificationsEnabled) return;
    if (isDesktopRuntime()) return 'windows';
    if (browserNotificationState() === 'granted') return 'browser';
  };

  async function showSystem(payload: SystemNotice, tag: string, fallback: () => void) {
    if (!current()) return;
    const destination = surface();
    if (!destination || destination === 'foreground') return fallback();
    const { eventId, path, title, body } = payload;
    const sound = latest.current.mailNotificationSound === true;
    if (destination === 'browser') {
      const result = showBrowserNotification(latest.current, title, { body, tag, silent: !sound }, window, path, fallback, current);
      if (result !== 'requested') fallback();
      return;
    }
    if (path) {
      routes.set(eventId, path);
      if (routes.size > 512) routes.delete(routes.keys().next().value!);
    }
    try {
      if (await desktopPlatform.notifyNative({ ...payload, sound })) return;
    } catch {
      // No native banner was accepted.
    }
    routes.delete(eventId);
    if (current()) fallback();
  }

  // A claimed event cannot be offered a second time. Only definite display
  // failures are retried locally. Never start a card timer in a hidden tab.
  const deferred = new Map<string, { show: () => void; until: number }>();
  let expiration: number | undefined;
  const purgeExpired = () => {
    window.clearTimeout(expiration);
    let next = Infinity;
    const now = Date.now();
    for (const [id, item] of deferred) {
      if (item.until <= now) deferred.delete(id);
      else next = Math.min(next, item.until);
    }
    if (next !== Infinity) expiration = window.setTimeout(purgeExpired, next - now);
  };
  const defer = (id: string, show: () => void, lifetime = 120_000) => {
    if (!current() || !(lifetime > 0)) return;
    if (isMailForeground()) return show();
    deferred.set(id, { show, until: Date.now() + lifetime });
    if (deferred.size > 128) deferred.delete(deferred.keys().next().value!);
    purgeExpired();
  };

  function flush() {
    if (!current() || !isMailForeground()) return;
    window.clearTimeout(expiration);
    for (const [key, item] of deferred) {
      deferred.delete(key);
      if (item.until > Date.now()) item.show();
    }
  }

  function dispose() {
    if (stopClicks) stopClicks();
    routes.clear();
    window.clearTimeout(expiration);
    deferred.clear();
  }

  return { surface, showSystem, defer, flush, dispose };
}
