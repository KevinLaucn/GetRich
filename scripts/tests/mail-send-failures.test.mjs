import assert from 'node:assert/strict';
import test from 'node:test';
import { projectMailSendFailures } from '../../app/frontend/src/features/mail/mail-send-failures.ts';

test('only verified failures and hard bounces appear on Sent', () => {
  const failed = { jobId: 'failed', state: 'failed' };
  const ambiguous = { jobId: 'unknown', state: 'unconfirmed' };
  const complete = { jobId: 'done', state: 'sent' };
  const bounce = { jobId: 'bounced', state: 'sent', deliveryFailure: { threadIds: ['known', 'original'] } };
  const legacyBounce = { jobId: 'old', state: 'sent', deliveryFailure: { smtpCode: 550 } };
  const projected = projectMailSendFailures([ambiguous, complete, failed, bounce, legacyBounce]);
  assert.deepEqual(projected.failedAttempts, [failed]);
  assert.deepEqual([...projected.bouncedThreadIds], ['known', 'original']);
  assert.equal(projected.hasFailure, true);
  assert.equal(projected.failureCount, 3);
  assert.equal(projectMailSendFailures([legacyBounce]).hasFailure, true);
  assert.equal(projectMailSendFailures([legacyBounce]).failureCount, 1);
  assert.equal(projectMailSendFailures([complete, ambiguous, { state: 'cancelled' }, { state: 'pending' }]).hasFailure, false);
  assert.equal(projectMailSendFailures([complete, ambiguous, { state: 'cancelled' }, { state: 'pending' }]).failureCount, 0);
});
