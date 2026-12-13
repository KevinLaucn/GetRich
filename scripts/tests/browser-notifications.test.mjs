import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  browserNotificationState,
  requestBrowserNotifications,
  showBrowserNotification,
} from '../../frontend/src/services/browser-notifications.js';

test('permission request only occurs on a supported secure origin with undecided permission', async () => {
  let requests = 0;
  class Notification {
    static permission = 'default';
    static async requestPermission() {
      requests++;
      return this.permission;
    }
  }
  const browser = { isSecureContext: false, Notification };
  assert.equal(await requestBrowserNotifications(browser), 'insecure');
  browser.isSecureContext = true;
  assert.equal(browserNotificationState({ isSecureContext: true }), 'unsupported');
  assert.equal(await requestBrowserNotifications(browser), 'default');
  Notification.permission = 'denied';
  assert.equal(await requestBrowserNotifications(browser), 'denied');
  Notification.permission = 'granted';
  assert.equal(await requestBrowserNotifications(browser), 'granted');
  assert.equal(requests, 1);
});

test('delivery requires opt-in, native permission and no active quiet hours', () => {
  const calls = [];
  class Notification {
    static permission = 'denied';
    constructor(...args) {
      calls.push(args);
    }
  }
  const browser = { isSecureContext: true, Notification };
  const profile = { browserNotificationsEnabled: true };
  const send = (profile) => showBrowserNotification(profile, 'Title', {}, browser);
  assert.equal(send({}), 'off');
  assert.equal(send(profile), 'denied');
  Notification.permission = 'granted';
  const now = new Date();
  const time = (hour) => String((hour + 24) % 24).padStart(2, '0') + ':00';
  assert.equal(
    send({
      ...profile,
      quietHoursEnabled: true,
      quietHoursStart: time(now.getHours()),
      quietHoursEnd: time(now.getHours() + 1),
    }),
    'quiet',
  );
  assert.deepEqual(calls, []);
  assert.equal(send(profile), 'requested');
  assert.deepEqual(calls, [['Title', {}]]);
});
