import assert from 'node:assert/strict';
import test from 'node:test';
import { applyMailBatch } from '../../app/frontend/src/features/mail/mail-action-state.ts';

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

test('bulk archive skips drafts and bulk trash can be restored to original folders', () => {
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
    ['已归档', '草稿', '已发送'],
  );
});
