import assert from 'node:assert/strict';
import test from 'node:test';
import { subscribeDateTimeState } from '../../app/frontend/src/lib/datetime/clock.ts';

test('the shared clock publishes the current minute immediately when resubscribed after inactivity', (t) => {
  let now = Date.parse('2026-12-29T23:59:30Z');
  t.mock.method(Date, 'now', () => now);
  let initialUpdates = 0;
  const unmount = subscribeDateTimeState(() => { initialUpdates += 1; });
  unmount();
  now = Date.parse('2026-12-30T00:00:30Z');
  let resumedUpdates = 0;
  const unsubscribe = subscribeDateTimeState(() => { resumedUpdates += 1; });
  let sameMinuteUpdates = 0;
  const unsubscribeSecond = subscribeDateTimeState(() => { sameMinuteUpdates += 1; });
  try {
    // No timer or visibility event has run since the last subscriber unmounted.
    assert.equal(initialUpdates, 1);
    assert.equal(resumedUpdates, 1);
    assert.equal(sameMinuteUpdates, 0);
  } finally {
    unsubscribeSecond();
    unsubscribe();
  }
});
