import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dateBuckets,
  dateGroup,
  mailClock,
  mailDetailedTimestamp,
  mailListDate,
  mailTimestamp,
} from '../../frontend/src/features/mail/mail-time.js';

test('mail timestamps use the Chinese date, weekday and 24-hour time', () => {
  assert.deepEqual(mailTimestamp({ date: '2026-12-12', clock: '04:07' }), {
    full: '12月12日 周六 4:07',
    compact: '12月12日 4:07',
    dateTime: '2026-12-12T04:07',
  });
  assert.equal(mailClock(new Date(2026, 11, 12, 0, 9)), '00:09');
});

test('expanded email dates include the full year, weekday, offset, and padded clock', () => {
  const { text, dateTime } = mailDetailedTimestamp({ date: '2026-12-12', clock: '04:07' });
  assert.match(text, /^2026年12月12日\s*星期六 GMT.* 04:07$/);
  assert.equal(dateTime, '2026-12-12T04:07');
  const dateOnly = mailDetailedTimestamp({ date: '2026-12-12' });
  assert.doesNotMatch(dateOnly.text, /GMT|:/);
});

test('old rows without a clock keep a date without invented hours', () => {
  assert.deepEqual(mailTimestamp({ date: '2026-12-11', time: '刚刚' }), {
    full: '12月11日 周五',
    compact: '12月11日',
    dateTime: '2026-12-11',
  });
  assert.equal(mailTimestamp({}).full, '');
});

test('list dates only show time, weekday, or month/day depending on their own date', () => {
  const now = new Date(2026, 11, 12, 9);
  const bucket = dateBuckets(now);
  const list = (date) => mailListDate({ date, clock: '04:07' }, bucket(date));
  assert.equal(list('2026-12-12'), '04:07');
  assert.equal(list('2026-12-11'), '04:07');
  assert.equal(list('2026-12-09'), '周三');
  assert.equal(list('2026-11-12'), '11月12日');
  assert.equal(dateGroup(now)('2026-12-09'), '过去 7 天');
});
