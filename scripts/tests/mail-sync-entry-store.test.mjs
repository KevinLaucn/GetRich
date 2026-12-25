import assert from 'node:assert/strict';
import test from 'node:test';
import { createMailSyncEntryStore } from '../../app/frontend/src/features/mail/mail-sync-entry-store.ts';

test('mailbox status changes publish only that mailbox and preserve snapshot identity on identical updates', () => {
  const scope = 'server::owner::live:1';
  const store = createMailSyncEntryStore(scope);
  let a = 0, b = 0;
  const off = store.subscribe('a', () => a++);
  store.subscribe('b', () => b++);
  store.update(scope, 'a', () => ({ pending: true }));
  const first = store.snapshot(scope, 'a');
  store.update(scope, 'a', current => current);
  assert.equal(store.snapshot(scope, 'a'), first);
  assert.deepEqual([a,b], [1,0]);
  store.update(scope, 'b', () => ({ unavailable:'offline' }));
  assert.deepEqual([a,b], [1,1]);
  off();
  store.update(scope, 'a', () => ({ pending: false }));
  assert.deepEqual([a,b], [1,1]);
});

test('scope changes synchronously hide old entries, publish clears and reject late updates', () => {
  const store = createMailSyncEntryStore('owner:1');
  let clears = 0;
  store.subscribe('same-id', () => clears++);
  store.update('owner:1', 'same-id', () => ({ pending:true }));
  assert.equal(store.snapshot('owner:2', 'same-id'), undefined);
  store.reset('owner:2');
  assert.equal(clears, 2);
  assert.equal(store.snapshot('owner:1', 'same-id'), undefined);
  assert.equal(store.snapshot('owner:2', 'same-id'), undefined);
  store.update('owner:1', 'same-id', () => ({ unavailable: 'late response' }));
  assert.equal(clears, 2);
  store.update('owner:2', 'same-id', () => ({ pending:false }));
  assert.deepEqual(store.snapshot('owner:2','same-id'), { pending:false });
  assert.equal(clears, 3);
});
