import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  browserNotificationState,
  requestBrowserNotifications,
  showBrowserNotification,
  notifyNewMail,
} from '../../app/frontend/src/services/browser-notifications.ts';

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

test('new mail respects mailbox scope and disables sender, subject and snippet preview', () => {
  const calls = [];
  class Notification {
    static permission = 'granted';
    constructor(...args) { calls.push(args); }
  }
  const browser = { isSecureContext: true, Notification };
  const message = { id: 'message-2', accountId: 'mailbox-b', sender: 'Sender', subject: 'Subject', snippet: 'Snippet' };
  const profile = { browserNotificationsEnabled: true, mailNotificationScope: 'mailbox-a' };
  assert.equal(notifyNewMail(profile, message, browser), 'filtered');
  assert.equal(notifyNewMail(profile, {}, browser), 'filtered');
  assert.equal(notifyNewMail({ ...profile, mailNotificationScope: 'all', mailNotificationsEnabled: false }, message, browser), 'off');
  assert.equal(notifyNewMail({ ...profile, mailNotificationScope: 'all', mailNotificationPreview: false }, message, browser), 'requested');
  assert.equal(notifyNewMail({ ...profile, mailNotificationScope: 'mailbox-b' }, message, browser), 'requested');
  assert.deepEqual(calls, [
    ['收到新邮件', { body: '您有一封新邮件。', tag: 'getrich-mail:message-2' }],
    ['Sender', { body: 'Subject\nSnippet', tag: 'getrich-mail:message-2' }],
  ]);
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

test('fallback gives separate replies in one thread individual notifications, including equal timestamps', async () => {
  const { advanceNotificationPreview } = await import('../../app/frontend/src/features/mail/mail-notification-preview.ts');
  const first = { id: 'message-1', threadId: 'shared-thread', timestamp: 123 };
  const second = { id: 'message-2', threadId: 'shared-thread', timestamp: 123 };
  const initial = advanceNotificationPreview(undefined, [first]);
  assert.deepEqual(initial.fresh, []);
  const next = advanceNotificationPreview(initial.watermark, [first, second]);
  assert.deepEqual(next.fresh, [second]);
  assert.deepEqual(advanceNotificationPreview(next.watermark, [first, second]).fresh, []);
  const third = { id: 'message-3', threadId: 'shared-thread', timestamp: 124 };
  assert.deepEqual(advanceNotificationPreview(next.watermark, [third, second]).fresh, [third]);
});
