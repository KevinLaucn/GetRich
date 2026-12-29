import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NOTIFICATION_DURATION,
  NOTIFICATION_INTERACTION_POLICY,
  NOTIFICATION_POLICY,
  PRIORITY_RANK,
  formatNotificationAge,
  resolveNotificationDuration,
  resolveNotificationPlacement,
  resolveNotificationPriority,
} from '../notification-policy.ts';

test('notification policy enforces standard durations for events and tones', () => {
  assert.equal(NOTIFICATION_POLICY.visibleToasts, 3);
  assert.equal(NOTIFICATION_POLICY.gap, 12);
  assert.equal(NOTIFICATION_INTERACTION_POLICY.aggregationWindowMs, 3000);
  assert.equal(NOTIFICATION_INTERACTION_POLICY.transientDedupeWindowMs, 2000);
  assert.equal(NOTIFICATION_INTERACTION_POLICY.loadingDelayMs, 300);
  assert.equal(NOTIFICATION_INTERACTION_POLICY.loadingMinVisibleMs, 500);
  assert.equal(NOTIFICATION_INTERACTION_POLICY.maxVisible, 3);
  assert.equal(NOTIFICATION_INTERACTION_POLICY.maxPersistentVisible, 1);
  assert.equal(resolveNotificationDuration(undefined, 'success'), 3000);
  assert.equal(resolveNotificationDuration(undefined, 'error'), 8000);
  assert.equal(resolveNotificationDuration(undefined, 'loading'), Infinity);
  assert.equal(resolveNotificationDuration(undefined, 'progress'), Infinity);
  assert.equal(resolveNotificationDuration('mailSent', 'success'), 4000);
  assert.equal(resolveNotificationDuration('mailReceived', 'info'), 8000);
  assert.equal(resolveNotificationDuration('mailSendFailed', 'error'), 15000);
  assert.equal(resolveNotificationDuration('connectionLost', 'error'), Infinity);
  assert.equal(resolveNotificationDuration('authorizationExpired', 'warning'), Infinity);
  assert.equal(resolveNotificationDuration('syncCompleted', 'success'), 4000);
  assert.equal(resolveNotificationDuration('syncFailed', 'error'), 12000);
  assert.equal(resolveNotificationDuration('updateAvailable', 'info'), 15000);
  assert.equal(resolveNotificationDuration('mailReceived', 'info', 5000), 5000);
  assert.equal(NOTIFICATION_DURATION.default, 6000);
});

test('notification priority ranks critical > high > normal > low', () => {
  assert.ok(PRIORITY_RANK.critical > PRIORITY_RANK.high);
  assert.ok(PRIORITY_RANK.high > PRIORITY_RANK.normal);
  assert.ok(PRIORITY_RANK.normal > PRIORITY_RANK.low);
  assert.equal(resolveNotificationPriority('error'), 'high');
  assert.equal(resolveNotificationPriority('success'), 'normal');
  assert.equal(resolveNotificationPriority('info', 'critical'), 'critical');
});

test('task activity and alerts stay in the corner while short local feedback stays at the top', () => {
  assert.equal(resolveNotificationPlacement({ tone: 'success', title: '已归档' }), 'top');
  assert.equal(resolveNotificationPlacement({ tone: 'info', title: '结果待确认' }), 'top');
  assert.equal(resolveNotificationPlacement({ event: 'mailSent', tone: 'success' }), 'top');
  assert.equal(resolveNotificationPlacement({ event: 'mailSending', undoUntil: 1000, duration: Infinity }), 'top');
  assert.equal(resolveNotificationPlacement({ event: 'mailSending', placement: 'corner', duration: Infinity }), 'corner');
  assert.equal(resolveNotificationPlacement({ tone: 'error', placement: 'top' }), 'corner');
  assert.equal(resolveNotificationPlacement({ tone: 'warning', description: '部分未完成' }), 'corner');
  assert.equal(resolveNotificationPlacement({ source: 'sync', tone: 'success' }), 'corner');
  for (const event of [
    'mailReceived', 'mailOpened', 'chatReceived', 'taskReceived', 'syncRunning',
    'syncCompleted', 'syncFailed', 'connectionLost', 'mailSendFailed', 'authorizationExpired',
  ] as const) {
    assert.equal(resolveNotificationPlacement({ event }), 'corner', event);
  }
  assert.equal(resolveNotificationDuration('mailOpened', 'info'), 8000);
  assert.equal(resolveNotificationDuration('taskReceived', 'info'), 6000);
});

test('notification relative age formatting stays concise', () => {
  const now = 1_700_000_000_000;
  assert.equal(formatNotificationAge(now - 10_000, now), '刚刚');
  assert.equal(formatNotificationAge(now - 5 * 60_000, now), '5 分钟前');
  assert.equal(formatNotificationAge(now - 2 * 3_600_000, now), '2 小时前');
  assert.equal(formatNotificationAge(now - 3 * 86_400_000, now), '3 天前');
});
