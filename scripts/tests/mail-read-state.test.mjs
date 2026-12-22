import assert from 'node:assert/strict';
import test from 'node:test';
import {
  acknowledgeVisibleMessage, canClearThreadUnread, canRearmReadAck,
} from '../../app/frontend/src/features/mail/mail-read-state.ts';

test('only a complete conversation with no other unread or unknown messages can clear the list dot', () => {
  const acknowledged = { id: 'current', unread: true };
  const older = { id: 'older', unread: true };
  assert.equal(canClearThreadUnread([acknowledged], 'current', false), false);
  assert.equal(canClearThreadUnread([acknowledged, older], 'current', true), false);
  assert.equal(canClearThreadUnread([acknowledged, { id: 'older' }], 'current', true), false);
  assert.equal(canClearThreadUnread([older], 'current', true), false);
  assert.equal(canClearThreadUnread([acknowledged, { ...older, unread: false }], 'current', true), true);
});

test('a transient read-ack failure may recover once, and a second failure surfaces', async () => {
  let calls = 0;
  let waits = 0;
  const transient = Object.assign(new Error('temporary'), { status: 503 });
  assert.equal(await acknowledgeVisibleMessage(async () => {
    if (++calls === 1) throw transient;
  }, () => true, async () => { waits++; }), true);
  assert.deepEqual([calls, waits], [2, 1]);

  calls = 0;
  await assert.rejects(acknowledgeVisibleMessage(async () => {
    calls++;
    throw transient;
  }, () => true, async () => {}), transient);
  assert.equal(calls, 2);
});

test('manual read state changes cancel a planned retry; permission failures are not retried', async () => {
  let active = true;
  let calls = 0;
  assert.equal(await acknowledgeVisibleMessage(async () => {
    calls++;
    throw new TypeError('connection interrupted');
  }, () => active, async () => { active = false; }), false);
  assert.equal(calls, 1);

  await assert.rejects(acknowledgeVisibleMessage(async () => {
    throw Object.assign(new Error('not allowed'), { status: 403 });
  }, () => true, async () => assert.fail('must not retry permission errors')), { status: 403 });
  await assert.rejects(acknowledgeVisibleMessage(async () => {
    throw Object.assign(new Error('provider decline'), { status: 502, code: 'provider_rejected' });
  }, () => true, async () => assert.fail('must not retry provider declines')), { code: 'provider_rejected' });
});

test('a native transport connection failure can retry the same acknowledgment', async () => {
  let attempted = 0;
  assert.equal(await acknowledgeVisibleMessage(async () => {
    if (!attempted++) throw '请求失败: isolated connection fixture';
  }, () => true, async () => {}), true);
  assert.equal(attempted, 2);
});

test('a failed visible acknowledgment only re-arms on an explicit later event', () => {
  const retryAt = 15_000;
  assert.equal(canRearmReadAck(undefined, undefined, 0), true);
  assert.equal(canRearmReadAck(retryAt, undefined, 40_000), false);
  assert.equal(canRearmReadAck(retryAt, 'scroll', 1_000), false);
  assert.equal(canRearmReadAck(retryAt, 'scroll', 16_000), true);
  assert.equal(canRearmReadAck(retryAt, 'focus', 16_000), true);
  assert.equal(canRearmReadAck(retryAt, 'online', 1_000), true);
});
