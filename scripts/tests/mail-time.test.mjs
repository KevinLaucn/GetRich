import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dateFields,
  dateGroup,
  mailClock,
  mailDetailedTimestamp,
  mailListTimestamp,
  mailTimestamp,
} from '../../app/frontend/src/features/mail/mail-time.ts';

import { getDateTimePreferences, setDateTimePreferences } from '../../app/frontend/src/lib/datetime/index.ts';

test('mail timestamps use the Chinese date, weekday and 24-hour time', () => {
  assert.deepEqual(mailTimestamp({ date: '2026-12-12', clock: '04:07' }), {
    full: '12月12日 周六 04:07',
    compact: '12月12日 04:07',
    dateTime: '2026-12-12T04:07',
  });
  assert.equal(mailClock(new Date(2026, 11, 12, 0, 9)), '00:09');
});

test('expanded email dates include the full year, weekday, offset, and padded clock', () => {
  const { text, dateTime } = mailDetailedTimestamp({ date: '2026-12-12', clock: '04:07' });
  assert.match(text, /^2026年12月12日 星期六 04:07:00 \(UTC[+-]\d{2}:\d{2}\)$/);
  assert.equal(dateTime, '2026-12-12T04:07');
  const dateOnly = mailDetailedTimestamp({ date: '2026-12-12' });
  assert.equal(dateOnly.text, '2026年12月12日 星期六');
});

test('old rows without a clock keep a date without invented hours', () => {
  assert.deepEqual(mailTimestamp({ date: '2026-12-11', time: '刚刚' }), {
    full: '12月11日 周五',
    compact: '12月11日',
    dateTime: '2026-12-11',
  });
  assert.equal(mailTimestamp({}).full, '');
});

test('list dates use time only today and calendar dates on other days', () => {
  const now = new Date(2026, 11, 12, 9);
  const list = (date) => mailListTimestamp({ date, clock: '4:07' }, now);
  assert.deepEqual(list('2026-12-12'), { text: '04:07', dateTime: '2026-12-12T04:07' });
  assert.equal(list('2026-12-11').text, '昨天');
  assert.equal(list('2026-12-09').text, '12月9日');
  assert.equal(list('2026-11-12').text, '11月12日');
  assert.equal(list('2025-11-12').text, '2025/11/12');
  assert.equal(mailListTimestamp({ date: '2026-12-12' }, now).text, '12月12日');
  assert.equal(mailListTimestamp({ date: '2026-12-31', clock: '23:59' }, new Date(2027, 0, 1)).text, '昨天');
  assert.equal(mailListTimestamp({ date: '2025-11-12' }, now).text, '2025/11/12');
  assert.equal(mailListTimestamp({}, now).text, '');
  assert.equal(dateGroup(now)('2026-12-09'), '过去 7 天');
});

test('live mail retains the provider instant across display preferences', () => {
  const prefs = getDateTimePreferences();
  const iso = '2026-12-16T16:04:37.000Z';
  try {
    setDateTimePreferences({ locale: 'zh-CN', timeZone: 'Asia/Shanghai', timeFormat: '24h' });
    const message = dateFields(Date.parse(iso) / 1000);
    assert.equal(message.date, '2026-12-17');
    assert.equal(mailTimestamp(message).full, '12月17日 周四 00:04');
    assert.deepEqual(mailListTimestamp(message, new Date(iso)), { text: '00:04', dateTime: iso });
    assert.equal(mailDetailedTimestamp(message).text, '2026年12月17日 星期四 00:04:37 (UTC+08:00)');

    setDateTimePreferences({ timeFormat: '12h' });
    assert.match(mailListTimestamp(message, new Date(iso)).text, /12:04/);
    assert.equal(mailDetailedTimestamp(message).dateTime, iso);

    setDateTimePreferences({ timeZone: 'America/New_York', timeFormat: '24h' });
    assert.equal(mailTimestamp(message).full, '12月16日 周三 11:04');
    const first = dateFields(Date.parse('2026-11-01T05:30:00Z') / 1000);
    const second = dateFields(Date.parse('2026-11-01T06:30:00Z') / 1000);
    assert.match(mailDetailedTimestamp(first).text, /01:30:00 \(UTC-04:00\)$/);
    assert.match(mailDetailedTimestamp(second).text, /01:30:00 \(UTC-05:00\)$/);
  } finally {
    setDateTimePreferences(prefs);
  }

  assert.deepEqual(dateFields(null), {});
  assert.deepEqual(dateFields(Number.NaN), {});
  assert.equal(dateFields(0).instant, '1970-01-01T00:00:00.000Z');
});
