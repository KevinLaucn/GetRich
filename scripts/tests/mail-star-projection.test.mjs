import assert from 'node:assert/strict';
import test from 'node:test';
import { projectMailMutationRows } from '../../app/frontend/src/features/mail/mail-mutation-projection.ts';

const a = { id: 'a', starred: false, unread: false };
const b = { id: 'b', starred: true, unread: false };
const change = (row, action) => ({ thread: row, row, action, sourceView: 'inbox', memberViews: new Set(['inbox']) });
const toggleA = new Map([['a', change(a, 'star')]]);
const toggleB = new Map([['b', change(b, 'unstar')]]);

test('a pending star toggles list row and instantly joins a cold Favorites list', () => {
  assert.deepEqual(projectMailMutationRows([a, b], 'inbox', toggleA), [{ ...a, starred: true }, b]);
  assert.deepEqual(projectMailMutationRows([], 'starred', toggleA), [{ ...a, starred: true }]);
  assert.deepEqual(projectMailMutationRows([a, b], 'starred', toggleA), [{ ...a, starred: true }, b]);
  assert.equal(a.starred, false, 'authoritative snapshot remains unchanged');
});

test('unstar removes only the Favorites entry and dropping overlay rolls back', () => {
  const persisted = [b];
  assert.deepEqual(projectMailMutationRows(persisted, 'starred', toggleB), []);
  assert.deepEqual(projectMailMutationRows(persisted, 'inbox', toggleB), [{ ...b, starred: false }]);
  assert.equal(projectMailMutationRows(persisted, 'starred', new Map()), persisted);
  assert.equal(b.starred, true);
});

test('committing a paged Favorites list does not inject the same record into later pages', () => {
  const secondPage = [b];
  assert.equal(projectMailMutationRows(secondPage, 'starred', toggleA, false), secondPage);
});

// Searching uses server-proven membership, not the currently visible subject or
// locally mutated row. Never insert an unknown match into even the first page.
test('optimistic search membership patches known results but does not insert other threads', () => {
  assert.deepEqual(projectMailMutationRows([a], 'inbox', toggleA, false), [{ ...a, starred: true }]);
  const unrelatedPage = [b];
  assert.equal(projectMailMutationRows(unrelatedPage, 'starred', toggleA, false), unrelatedPage);
});
