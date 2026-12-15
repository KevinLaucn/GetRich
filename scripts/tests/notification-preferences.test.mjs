import assert from 'node:assert/strict';
import test from 'node:test';
import {
  mailAccountUnreadEnabled,
  notificationQuietDefaults,
  quietHoursActive,
  setMailAccountUnread,
} from '../../app/frontend/src/services/notification-preferences.ts';

const at = (hour, minute = 0) => new Date(2026, 11, 12, hour, minute);
const overnight = { ...notificationQuietDefaults, quietHoursEnabled: true };

test('mailbox badge muting is opt-in and isolated by stable account ID', () => {
  const initial = { showMailUnreadCount: false };
  assert.equal(mailAccountUnreadEnabled(initial, 'studio'), true);
  const next = { ...initial, ...setMailAccountUnread(initial, 'studio', false) };
  assert.equal(mailAccountUnreadEnabled(next, 'studio'), false);
  assert.equal(mailAccountUnreadEnabled(next, 'orders'), true);
  assert.deepEqual(setMailAccountUnread(next, 'studio', false).mutedUnreadMailAccountIds, [
    'studio',
  ]);
  assert.deepEqual(setMailAccountUnread(next, 'studio', true).mutedUnreadMailAccountIds, []);
});

test('quiet hours span midnight and end exactly at the configured time', () => {
  assert.equal(quietHoursActive(overnight, at(21, 59)), false);
  assert.equal(quietHoursActive(overnight, at(22)), true);
  assert.equal(quietHoursActive(overnight, at(7, 59)), true);
  assert.equal(quietHoursActive(overnight, at(8)), false);
});

test('daytime, equal, and disabled quiet schedules', () => {
  const daytime = { ...overnight, quietHoursStart: '08:00', quietHoursEnd: '14:00' };
  assert.equal(quietHoursActive(daytime, at(9)), true);
  assert.equal(quietHoursActive(daytime, at(14)), false);
  assert.equal(quietHoursActive({ ...daytime, quietHoursEnd: '08:00' }, at(8)), false);
  assert.equal(quietHoursActive({ ...daytime, quietHoursEnd: 0 }, at(8)), false);
  assert.equal(quietHoursActive(notificationQuietDefaults, at(23)), false);
});
