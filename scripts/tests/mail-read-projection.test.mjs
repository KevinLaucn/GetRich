import assert from 'node:assert/strict';
import test from 'node:test';
import {
  beginMailReadProjection, clearMailReadProjection, getMailReadProjection,
  mailReadSummary, updateMailReadProof,
} from '../../app/frontend/src/features/mail/mail-read-projection.ts';

test('an optimistic read does not clear a thread with another unread, and ignores stale lists only for the proved revision', () => {
  const row = { id: 'conversation', unread: true };
  const scope = ['session', 'mailbox', row.id];
  const first = beginMailReadProjection(...scope, 'first');
  assert.equal(beginMailReadProjection(...scope, 'first'), null);
  updateMailReadProof(...scope, { revision: 'original', ids: ['first', 'second'] });
  assert.equal(mailReadSummary(getMailReadProjection(), 'session', 'mailbox', row, 'original').unread, true);
  const second = beginMailReadProjection(...scope, 'second');
  assert.equal(mailReadSummary(getMailReadProjection(), 'session', 'mailbox', row, 'original').unread, false);
  assert.equal(mailReadSummary(getMailReadProjection(), 'session', 'mailbox', row, 'new-arrival').unread, true);
  assert.equal(mailReadSummary(getMailReadProjection(), 'other-session', 'mailbox', row, 'original').unread, true);
  second.settle();
  assert.equal(mailReadSummary(getMailReadProjection(), 'session', 'mailbox', row, 'original').unread, true);
  clearMailReadProjection(...scope);
  assert.equal(first.isActive(), false);
  const newer = beginMailReadProjection(...scope, 'first');
  assert.equal(first.settle(), false);
  assert.equal(newer.isActive(), true);
  clearMailReadProjection(...scope);
});
