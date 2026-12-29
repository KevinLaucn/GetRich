import assert from 'node:assert/strict';
import test from 'node:test';
import { applyMailBatch } from '../../app/frontend/src/features/mail/mail-action-state.ts';
import { mailBatchFeedback, mailMutationFailure, mailMutationFeedback } from '../../app/frontend/src/features/mail/mail-mutation-feedback.ts';
import { hasMailFeedback, markMailFeedback } from '../../app/frontend/src/features/mail/mail-feedback-receipts.ts';

test('terminal feedback survives an expired card only for its job and login, with bounded lifetime and capacity', (t) => {
  const key = i => 'mail-mutation:00000000-0000-4000-8000-' + String(i).padStart(12, '0');
  const now = t.mock.method(Date, 'now', () => 1000);
  const outbox = key(1).replace('mutation', 'outbox');
  markMailFeedback(outbox, 'scope-1');
  markMailFeedback('mail-outbox:request-key', 'scope-1');
  assert.equal(hasMailFeedback('mail-outbox:request-key', 'scope-1'), false);
  assert.equal(hasMailFeedback(outbox, 'scope-2'), false);
  assert.equal(hasMailFeedback(key(1), 'scope-1'), false);
  now.mock.mockImplementation(() => 16_000);
  assert.equal(hasMailFeedback(outbox, 'scope-1'), true);
  now.mock.mockImplementation(() => 121_000);
  assert.equal(hasMailFeedback(outbox, 'scope-1'), false);
  for (let i = 0; i <= 512; i++) markMailFeedback(key(i), 'scope-1');
  assert.equal(hasMailFeedback(key(0), 'scope-1'), false);
  assert.equal(hasMailFeedback(key(1), 'scope-1'), true);
  markMailFeedback(outbox, 'scope-2');
  assert.equal(hasMailFeedback(key(1), 'scope-1'), false);
});

const fixture = [
  { id: 'a', folder: '收件箱', unread: true },
  { id: 'b', folder: '草稿', unread: false },
  { id: 'c', folder: '已发送', unread: true },
];

test('bulk read changes selected messages only, preserving other objects', () => {
  const batch = applyMailBatch(fixture, new Set(['a', 'b']), 'read');
  assert.equal(batch.count, 1);
  assert.equal(batch.rows[0].unread, false);
  assert.equal(batch.rows[1], fixture[1]);
  assert.equal(batch.rows[2], fixture[2]);
});

test('single mail feedback keeps read and star changes silent and never renders raw failures', () => {
  for (const action of ['read', 'unread', 'star', 'unstar']) {
    assert.equal(mailMutationFeedback(action, 'success', true), null);
  }
  assert.equal(mailMutationFeedback('archive', 'success', true).title, '已归档');
  assert.equal(mailMutationFeedback('restore', 'success', true).title, '已移回收件箱');
  assert.equal(mailMutationFeedback('spam', 'success', true).title, '已移至垃圾邮件');
  for (const error of [{ status: 408 }, { status: 503 }, new Error('secret-provider-response'), { code: 'mail_mutation_pending', status: 404 }]) {
    const feedback = mailMutationFeedback('archive', mailMutationFailure(error), false);
    assert.equal(feedback.placement, 'top');
    assert.match(feedback.title, /待确认/);
    assert.doesNotMatch(JSON.stringify(feedback), /secret|失败/);
  }
  assert.equal(mailMutationFailure({ status: 403 }), 'failed');
  assert.equal(mailMutationFailure({ mutationTerminal: true, code: 'provider_auth' }), 'failed');
  assert.equal(mailMutationFailure({ mutationTerminal: true, code: 'mail_mutation_partial' }), 'partial');
  assert.equal(mailMutationFeedback('archive', 'failed', true).placement, 'corner');
});

test('one batch notification counts confirmed, partial, failed and uncertain operations separately', () => {
  const complete = mailBatchFeedback('archive', ['success', 'success']);
  assert.equal(complete.title, '已归档 2 个会话');
  assert.equal(complete.placement, 'top');
  const mixed = mailBatchFeedback('trash', ['success', 'unknown', 'partial', 'failed', 'failed']);
  assert.equal(mixed.title, '已移至废纸篓 1 个会话');
  assert.match(mixed.description, /2 个失败，1 个未全部完成，1 个待确认/);
  assert.equal(mixed.placement, 'corner');
  const pending = mailBatchFeedback('star', ['success', 'unknown']);
  assert.equal(pending.placement, 'top');
  assert.match(pending.title, /1 个待确认/);
  assert.equal(mailBatchFeedback('read', ['failed']).tone, 'error');
});

test('bulk archive skips drafts and restoring Trash always returns to Inbox', () => {
  const targets = new Set(['a', 'b']);
  const archived = applyMailBatch(fixture, targets, 'archive');
  assert.equal(archived.count, 1);
  const trashed = applyMailBatch(archived.rows, targets, 'trash');
  assert.equal(trashed.count, 2);
  assert.deepEqual(
    trashed.rows.map((x) => x.folder),
    ['废纸篓', '废纸篓', '已发送'],
  );
  const restored = applyMailBatch(trashed.rows, targets, 'restoreTrash');
  assert.equal(restored.count, 2);
  assert.deepEqual(
    restored.rows.map((x) => x.folder),
    ['收件箱', '收件箱', '已发送'],
  );
});
