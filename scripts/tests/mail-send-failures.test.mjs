import assert from 'node:assert/strict';
import test from 'node:test';
import { projectMailSendFailures, reconcileOptimisticReplies } from '../../app/frontend/src/features/mail/mail-send-failures.ts';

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

test('reconcileOptimisticReplies keeps optimistic A when another device sends B, and replaces A only on authoritative ID match', () => {
  const optA = {
    requestKey: 'req-a',
    jobId: 'job-a',
    accountId: 'acc-1',
    threadId: 'thread-1',
    status: 'sent_syncing',
    matchedMessageId: 'opaque-msg-a',
    message: { id: 'optimistic:req-a', sent: false, body: 'Reply A' },
  };
  const optNoId = {
    requestKey: 'req-c',
    jobId: 'job-c',
    accountId: 'acc-1',
    threadId: 'thread-1',
    status: 'sent_syncing',
    message: { id: 'optimistic:req-c', sent: false, body: 'Reply C' },
  };
  const incoming1 = { id: 'opaque-msg-1', sent: false, body: 'Original' };
  const otherDeviceSentB = { id: 'opaque-msg-b', sent: true, body: 'Sent from phone B' };
  const formalA = { id: 'opaque-msg-a', sent: true, body: 'Reply A' };

  // Another device's sent message B arrives first -> A and C MUST remain visible
  const step1 = reconcileOptimisticReplies([incoming1, otherDeviceSentB], [optA, optNoId]);
  assert.deepEqual(step1.matchedRequestKeys, []);
  assert.deepEqual(step1.visibleOptimistic.map((x) => x.requestKey), ['req-a', 'req-c']);

  // Formal A arrives -> A is replaced cleanly, C (without authoritative ID) remains visible
  const step2 = reconcileOptimisticReplies([incoming1, otherDeviceSentB, formalA], [optA, optNoId]);
  assert.deepEqual(step2.matchedRequestKeys, ['req-a']);
  assert.deepEqual(step2.visibleOptimistic.map((x) => x.requestKey), ['req-c']);
});
