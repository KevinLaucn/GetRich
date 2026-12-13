import { quietHoursActive } from './notification-preferences.js';

export function browserNotificationState(browser = globalThis) {
  if (!browser.isSecureContext) return 'insecure';
  if (typeof browser.Notification !== 'function') return 'unsupported';
  return browser.Notification.permission;
}

export async function requestBrowserNotifications(browser = globalThis) {
  const state = browserNotificationState(browser);
  if (state !== 'default') return state;
  if (typeof browser.Notification.requestPermission !== 'function') return 'unsupported';
  return browser.Notification.requestPermission();
}

// Both the browser permission and this account's preference are required.
export function showBrowserNotification(profile, title, options, browser = globalThis) {
  if (profile.browserNotificationsEnabled !== true) return 'off';
  const state = browserNotificationState(browser);
  if (state !== 'granted') return state;
  if (quietHoursActive(profile)) return 'quiet';
  try {
    new browser.Notification(title, options);
    return 'requested';
  } catch {
    return 'failed';
  }
}
