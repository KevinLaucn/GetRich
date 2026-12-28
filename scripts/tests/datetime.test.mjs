import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareDateTimes,
  formatCompactDateTime,
  formatDateGroup,
  formatDateTime,
  formatDetailDateTime,
  formatFullDateTime,
  formatRelativeTime,
  getDateGroupKey,
  isSameLocalDay,
  parseDateTime,
} from '../../app/frontend/src/lib/datetime/index.ts';

const shanghai24 = { locale: 'zh-CN', timeZone: 'Asia/Shanghai', timeFormat: '24h' };
const shanghai12 = { locale: 'zh-CN', timeZone: 'Asia/Shanghai', timeFormat: '12h' };
const newYorkEn = { locale: 'en-US', timeZone: 'America/New_York', timeFormat: '12h' };

test('compact, detail, and full formatting follow today, yesterday, this-year, and cross-year rules', () => {
  const now = new Date('2026-12-16T12:00:00Z'); // 20:00 in UTC+8

  // Same local day
  const today = '2026-12-16T10:56:32Z'; // 18:56:32 in UTC+8
  assert.equal(formatCompactDateTime(today, shanghai24, now), '18:56');
  assert.equal(formatDetailDateTime(today, shanghai24, now), '今天 18:56');
  assert.equal(formatFullDateTime(today, shanghai24), '2026年12月16日 星期三 18:56:32 (UTC+08:00)');

  // Yesterday across midnight in UTC+8
  const yesterday = '2026-12-15T15:30:00Z'; // 23:30 in UTC+8 (2026-12-15)
  assert.equal(formatCompactDateTime(yesterday, shanghai24, now), '昨天');
  assert.equal(formatDetailDateTime(yesterday, shanghai24, now), '昨天 23:30');

  // Earlier in same year
  const sameYear = '2026-12-14T10:00:00Z';
  assert.equal(formatCompactDateTime(sameYear, shanghai24, now), '12月14日');
  assert.equal(formatDetailDateTime(sameYear, shanghai24, now), '12月14日 18:00');

  // Previous year
  const prevYear = '2025-12-16T10:00:00Z';
  assert.equal(formatCompactDateTime(prevYear, shanghai24, now), '2025/12/16');
  assert.equal(formatDetailDateTime(prevYear, shanghai24, now), '2025/12/16 18:00');
});

test('supports leap years, negative timezones, DST transitions, 12h/24h, and en-US locale', () => {
  // Leap year Feb 29
  const leap = parseDateTime('2024-02-29');
  assert.equal(leap?.dateKey, '2024-02-29');
  assert.equal(formatFullDateTime('2024-02-29', shanghai24), '2024年2月29日 星期四');

  // Invalid leap date
  assert.equal(parseDateTime('2025-02-29'), null);

  // Pure date must NEVER shift day across negative timezone (America/New_York UTC-5)
  assert.equal(parseDateTime('2026-12-16', newYorkEn)?.dateKey, '2026-12-16');
  assert.equal(formatFullDateTime('2026-12-16', newYorkEn), 'Wednesday, Dec 16, 2026');

  // DST transition in New York: 2026-07-01 (EDT UTC-4) vs 2026-12-16 (EST UTC-5)
  assert.match(formatFullDateTime('2026-07-01T16:00:00Z', newYorkEn), /\(UTC-04:00\)$/);
  assert.match(formatFullDateTime('2026-12-16T16:00:00Z', newYorkEn), /\(UTC-05:00\)$/);

  // 12h vs 24h
  assert.match(formatDateTime('2026-12-16T10:56:00Z', 'time', shanghai12), /6:56/);
  assert.equal(formatDateTime('2026-12-16T10:56:00Z', 'time', shanghai24), '18:56');
});

test('handles Unix seconds, milliseconds, invalid values, relative time, grouping, and sorting', () => {
  const now = new Date('2026-12-16T12:00:00Z');
  // Unix seconds vs milliseconds
  const secParsed = parseDateTime(1765886192, shanghai24);
  const msParsed = parseDateTime(1765886192000, shanghai24);
  assert.equal(secParsed?.ms, msParsed?.ms);

  // Invalid / null values
  assert.equal(parseDateTime(null), null);
  assert.equal(parseDateTime('invalid-date'), null);
  assert.equal(formatDateTime(undefined, 'compact'), '');

  // Relative time
  assert.equal(formatRelativeTime(new Date(now.getTime() - 20_000), shanghai24, now), '刚刚');
  assert.equal(formatRelativeTime(new Date(now.getTime() - 5 * 60_000), shanghai24, now), '5分钟前');
  assert.equal(formatRelativeTime(new Date(now.getTime() - 2 * 3600_000), shanghai24, now), '2小时前');

  // Grouping & sorting
  assert.equal(getDateGroupKey('2026-12-16T15:00:00Z', now, shanghai24), 'today');
  assert.equal(formatDateGroup('2026-12-15T15:00:00Z', shanghai24, now), '昨天');
  assert.equal(isSameLocalDay('2026-12-16T01:00:00Z', '2026-12-16T15:00:00Z', shanghai24), true);
  assert.ok(compareDateTimes('2026-12-15T10:00:00Z', '2026-12-16T10:00:00Z') < 0);
});

test('cached Intl formatters process 5,000 list items swiftly', () => {
  const now = new Date('2026-12-16T12:00:00Z');
  const start = performance.now();
  for (let i = 0; i < 5000; i++) {
    formatCompactDateTime(1765886192 - i * 3600, shanghai24, now);
  }
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 1000, `Expected <1000ms for 5000 formats, got ${elapsed}ms`);
});

test('precise synchronization timestamps distinguish seconds and retain the date for earlier days', () => {
  const now = new Date('2026-12-26T06:20:57Z');
  assert.equal(formatDateTime('2026-12-26T06:20:29Z', 'precise', shanghai24, now), '14:20:29');
  assert.equal(formatDateTime('2026-12-26T06:18:39Z', 'precise', shanghai24, now), '14:18:39');
  assert.equal(formatDateTime('2026-12-25T06:18:39Z', 'precise', shanghai24, now), '昨天 14:18:39');
  assert.match(formatDateTime('2026-12-26T06:20:29Z', 'precise', shanghai12, now), /2:20:29/);
  assert.equal(formatDateTime('invalid', 'precise', shanghai24, now), '');
});

test('shared dispatcher preserves date-only values without fabricating a time', () => {
  const day = '2026-12-16';
  const now = new Date('2026-12-16T00:00:00Z');
  const kiritimati24 = { ...shanghai24, timeZone: 'Pacific/Kiritimati' };

  for (const prefs of [shanghai24, kiritimati24]) {
    assert.equal(formatDateTime(day, 'compact', prefs, now), '12月16日');
    assert.equal(formatDateTime(day, 'detail', prefs, now), '今天');
    assert.equal(formatDateTime(day, 'relative', prefs, now), '今天');
    assert.equal(formatDateTime(day, 'full', prefs, now), '2026年12月16日 星期三');
    assert.equal(formatDateTime(day, 'date', prefs, now), '今天');
    assert.equal(formatDateTime(day, 'precise', prefs, now), '今天');
    assert.equal(formatDateTime(day, 'time', prefs, now), '');
    assert.equal(formatDateTime('2026-12-15', 'detail', prefs, now), '昨天');
  }

  const instant = '2026-12-16T00:00:00Z';
  assert.equal(formatDateTime(instant, 'compact', kiritimati24, now), '14:00');
  assert.equal(formatDateTime(instant, 'detail', kiritimati24, now), '今天 14:00');
  assert.equal(formatDateTime(instant, 'relative', kiritimati24, now), '刚刚');
  assert.equal(formatDateTime(instant, 'full', kiritimati24, now),
    '2026年12月16日 星期三 14:00:00 (UTC+14:00)');
});
