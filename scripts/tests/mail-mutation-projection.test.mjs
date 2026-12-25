import assert from 'node:assert/strict';
import test from 'node:test';
import {
  mutationCountDeltas, projectMailMutationRows, projectMutationThread,
} from '../../app/frontend/src/features/mail/mail-mutation-projection.ts';

const a = { id: 'a', unread: true, starred: true };
const b = { id: 'b', unread: true, starred: false };
const change = (action, row = a, sourceView = 'inbox', memberViews = [sourceView]) => ({
  scope: 'scope', account: 'account', action, row, thread: row, sourceView,
  memberViews: new Set(memberViews),
});
const changes = (...entries) => new Map(entries.map(entry => [entry.thread.id, entry]));

test('pending trash survives stale inbox refresh and cold Trash; rollback never mutates authoritative snapshots', () => {
  const pending = changes(change('trash'));
  const original = [a, b];
  assert.deepEqual(projectMailMutationRows(original, 'inbox', pending), [b]);
  assert.deepEqual(projectMailMutationRows([a, { ...b, subject: 'newly received' }], 'inbox', pending),
    [{ ...b, subject: 'newly received' }]);
  assert.deepEqual(projectMailMutationRows([], 'trash', pending), [a]);
  assert.deepEqual(projectMailMutationRows([a], 'junk', pending), []);
  assert.deepEqual(projectMailMutationRows(original, 'all', pending), [b]);
  assert.deepEqual(projectMailMutationRows([a], 'trash', pending), [a], 'authoritative completion not duplicated');
  assert.equal(projectMailMutationRows(original, 'inbox', changes()), original);
  assert.deepEqual(original, [a, b]);
  assert.deepEqual(mutationCountDeltas(change('trash')), { inbox: -1, trash: 1 });
});

test('a newly arrived member in a pending conversation remains visible', () => {
  const original = { ...a, timestamp: 10, count: 2 };
  const newer = { ...original, timestamp: 20, count: 3 };
  for (const action of ['archive', 'trash', 'spam', 'read']) {
    assert.deepEqual(projectMailMutationRows([newer], 'inbox', changes(change(action, original))), [newer]);
  }
});

test('restore returns to Inbox and removes local archive projection; local archive leaves All and Sent alone', () => {
  const restore = changes(change('restore', a, 'trash'));
  assert.deepEqual(projectMailMutationRows([a], 'trash', restore), []);
  assert.deepEqual(projectMailMutationRows([], 'inbox', restore), [a]);
  assert.deepEqual(projectMailMutationRows([], 'all', restore), [a]);
  assert.deepEqual(projectMailMutationRows([a], 'archive', restore), []);
  assert.deepEqual(mutationCountDeltas(change('restore', a, 'trash')), { inbox: 1, trash: -1 });
  const archive = changes(change('archive'));
  assert.deepEqual(projectMailMutationRows([a], 'inbox', archive), []);
  assert.deepEqual(projectMailMutationRows([], 'archive', archive), [a]);
  assert.deepEqual(projectMailMutationRows([a], 'all', archive), [a]);
  assert.deepEqual(projectMailMutationRows([a], 'sent', archive), [a]);
});

test('read and star stage independently and use positive evidence only for sidebar counts', () => {
  const read = change('read');
  const star = change('star', b);
  const pending = changes(read, star);
  assert.deepEqual(projectMailMutationRows([a, b], 'inbox', pending),
    [{ ...a, unread: false }, { ...b, starred: true }]);
  assert.deepEqual(projectMailMutationRows([], 'starred', pending), [{ ...b, starred: true }]);
  assert.deepEqual(projectMutationThread(a, read), { ...a, unread: false });
  assert.deepEqual(mutationCountDeltas(read), { inbox: -1 });
  assert.deepEqual(mutationCountDeltas(change('read', a, 'all')), {});
  assert.deepEqual(mutationCountDeltas(change('read', a, 'junk')), { junk: -1 });
  assert.deepEqual(projectMailMutationRows([], 'starred', changes(change('star', b, 'trash'))), []);
});
