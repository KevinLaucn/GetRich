import { mailNotificationContent } from '../../../contracts/mail/notification-content.mjs';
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

const soundContexts = new WeakMap();

function soundContext(browser) {
  const AudioContextCtor = browser.AudioContext ?? browser.webkitAudioContext;
  if (typeof AudioContextCtor !== 'function') return null;
  let context = soundContexts.get(browser);
  if (!context || context.state === 'closed') {
    context = new AudioContextCtor();
    soundContexts.set(browser, context);
  }
  return context;
}

// Invoke only on a user gesture so audio can play later without a second click.
export function primeNotificationSound(browser = globalThis) {
  try {
    const context = soundContext(browser);
    if (context?.state === 'suspended') void context.resume().catch(() => {});
  } catch { /* audio unavailable */ }
}

export function playNotificationSound(browser = globalThis) {
  try {
    const context = soundContext(browser);
    if (!context || context.state !== 'running') return false;
    const osc = context.createOscillator();
    const gain = context.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, context.currentTime);
    gain.gain.setValueAtTime(0.06, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, context.currentTime + 0.18);
    osc.connect(gain);
    gain.connect(context.destination);
    osc.start();
    osc.stop(context.currentTime + 0.18);
    osc.onended = () => { osc.disconnect(); gain.disconnect(); };
    return true;
  } catch {
    return false;
  }
}

export function notifyNewMail(profile, { id, accountId, sender, subject, snippet, path } = {}, browser = globalThis) {
  if (profile.mailNotificationsEnabled === false) return 'off';
  const scope = profile.mailNotificationScope;
  if (scope && scope !== 'all' && scope !== accountId) return 'filtered';
  if (quietHoursActive(profile)) return 'quiet';
  if (profile.mailNotificationSound === true) playNotificationSound(browser);
  const { title, body } = mailNotificationContent(profile, { sender, subject, snippet });
  return showBrowserNotification(profile, title, { body, tag: id ? 'getrich-mail:' + id : 'getrich-mail' }, browser, path);
}

// Both the browser permission and this account's preference are required.
export function showBrowserNotification(profile, title, options, browser = globalThis, path) {
  if (profile.browserNotificationsEnabled !== true) return 'off';
  const state = browserNotificationState(browser);
  if (state !== 'granted') return state;
  if (quietHoursActive(profile)) return 'quiet';
  try {
    const notification = new browser.Notification(title, options);
    if (path) notification.onclick = () => {
      notification.close();
      browser.focus?.();
      browser.location?.assign(path);
    };
    return 'requested';
  } catch {
    return 'failed';
  }
}
