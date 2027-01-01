import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldUpdateTaskReminder, toLocalDateTimeInput } from '../../app/frontend/src/features/tasks/task-reminder.ts';

test('editing another field preserves a scheduled custom reminder in the repeated DST hour', () => {
  const originalTZ = process.env.TZ;
  try {
    process.env.TZ = 'America/New_York';
    const saved = { status: 'scheduled', preset: 'custom', remindAt: '2026-11-01T06:30:45Z' };
    const customLocal = toLocalDateTimeInput(saved.remindAt);
    assert.equal(customLocal, '2026-11-01T01:30');
    assert.equal(shouldUpdateTaskReminder({ preset: 'custom', customLocal }, saved), false);
    assert.equal(shouldUpdateTaskReminder({ preset: 'custom', customLocal: '2026-11-01T02:00' }, saved), true);
    assert.equal(shouldUpdateTaskReminder({ preset: 'none', customLocal: '' }, saved), true);
  } finally {
    if (originalTZ === undefined) delete process.env.TZ;
    else process.env.TZ = originalTZ;
  }
});

test('relative reminders are preserved and intentional changes still produce a patch', () => {
  const saved = { status: 'scheduled', preset: 'before1h', remindAt: '2026-11-01T06:30:00Z' };
  assert.equal(shouldUpdateTaskReminder({ preset: 'before1h', customLocal: '' }, saved), false);
  assert.equal(shouldUpdateTaskReminder({ preset: 'at_due', customLocal: '' }, saved), true);
  assert.equal(shouldUpdateTaskReminder({ preset: 'none', customLocal: '' }, null), false);
  assert.equal(shouldUpdateTaskReminder({ preset: 'before1h', customLocal: '' }, { ...saved, status: 'triggered' }), true);
});
