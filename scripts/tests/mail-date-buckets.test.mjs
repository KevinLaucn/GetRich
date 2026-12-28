import assert from 'node:assert/strict';
import test from 'node:test';
import { getDateTimePreferences, setDateTimePreferences } from '../../app/frontend/src/lib/datetime/index.ts';
import { monthAt } from '../../app/frontend/src/lib/local-date.ts';
import { dateBuckets } from '../../app/frontend/src/features/mail/mail-time.ts';

test('mail month buckets follow the account calendar when device and account time zones differ', () => {
  const originalTZ = process.env.TZ;
  const prefs = getDateTimePreferences();
  try {
    process.env.TZ = 'UTC';
    setDateTimePreferences({ timeZone: 'America/Los_Angeles' });
    const february = new Date('2026-02-15T12:00:00Z');
    const west = dateBuckets(february);
    assert.equal(west('2026-02-01'), 'month');
    assert.equal(west('2026-01-31'), 'previous');
    assert.equal(west('2025-12-31'), 'older');

    setDateTimePreferences({ timeZone: 'Asia/Shanghai' });
    const newYear = new Date('2026-12-31T18:00:00Z');
    const east = dateBuckets(newYear);
    assert.equal(monthAt(newYear, 0), '2027-01-01');
    assert.equal(monthAt(newYear, 1, 12), '2026-12-12');
    assert.equal(east('2026-12-31'), 'yesterday');
    assert.equal(east('2026-12-20'), 'previous');
    assert.equal(east('2026-11-30'), 'older');
  } finally {
    if (originalTZ === undefined) delete process.env.TZ;
    else process.env.TZ = originalTZ;
    setDateTimePreferences(prefs);
  }
});
