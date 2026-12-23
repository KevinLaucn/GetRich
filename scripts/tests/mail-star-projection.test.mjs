import assert from 'node:assert/strict';
import test from 'node:test';
import { projectMailStarRows } from '../../app/frontend/src/features/mail/mail-star-projection.ts';

const a = { id: 'a', starred: false };
const b = { id: 'b', starred: true };
const toggleA = new Map([['a', { thread: a, row: a, starred: true }]]);
const toggleB = new Map([['b', { thread: b, row: b, starred: false }]]);

test('a pending star toggles list row and instantly joins a cold Favorites list', () => {
  assert.deepEqual(projectMailStarRows([a, b], false, toggleA), [{ ...a, starred: true }, b]);
  assert.deepEqual(projectMailStarRows([], true, toggleA), [{ ...a, starred: true }]);
  assert.deepEqual(projectMailStarRows([a, b], true, toggleA), [{ ...a, starred: true }, b]);
  assert.equal(a.starred, false, 'authoritative snapshot remains unchanged');
});

test('unstar removes only the Favorites entry and dropping overlay rolls back', () => {
  const persisted = [b];
  assert.deepEqual(projectMailStarRows(persisted, true, toggleB), []);
  assert.deepEqual(projectMailStarRows(persisted, false, toggleB), [{ ...b, starred: false }]);
  assert.equal(projectMailStarRows(persisted, true, new Map()), persisted);
  assert.equal(b.starred, true);
});

test('committing a paged Favorites list does not inject the same record into later pages', () => {
  const secondPage = [b];
  assert.equal(projectMailStarRows(secondPage, true, toggleA, false), secondPage);
});
