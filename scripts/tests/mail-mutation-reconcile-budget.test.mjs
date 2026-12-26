import assert from 'node:assert/strict';
import test from 'node:test';
import { settleMailMutationViews } from '../../app/frontend/src/features/mail/mail-mutation-reconcile-budget.ts';

test('a failed view does not prevent the other view from converging', async () => {
  const controller = new AbortController();
  const completed = [];
  const results = await settleMailMutationViews(['inbox', 'other'], controller, async view => {
    if (view === 'other') throw Error('provider temporary error');
    completed.push(view);
  }, 1000);
  assert.deepEqual(completed, ['inbox']);
  assert.deepEqual(results.map(x => x.status), ['fulfilled', 'rejected']);
  assert.equal(controller.signal.aborted, false);
});

test('a hanging transport yields even if it ignores abort and late writes are fenced', async () => {
  const controller = new AbortController();
  let release;
  const writes = [];
  const result = await settleMailMutationViews(['hung', 'inbox'], controller, async (view, signal) => {
    if (view === 'hung') await new Promise(resolve => { release = resolve; });
    if (!signal.aborted) writes.push(view);
  }, 20);
  assert.equal(result[0].status, 'rejected');
  assert.equal(result[0].reason.name, 'TimeoutError');
  assert.equal(result[1].status, 'fulfilled');
  release();
  await Promise.resolve();
  assert.deepEqual(writes, ['inbox']);
  const next = await settleMailMutationViews(['later'], new AbortController(), async view => writes.push(view));
  assert.equal(next[0].status, 'fulfilled');
  assert.deepEqual(writes, ['inbox','later']);
});

test('scope retirement rejects outstanding refreshes and never starts a retired view', async () => {
  const controller = new AbortController();
  controller.abort();
  let started = false;
  const results = await settleMailMutationViews(['inbox'], controller, async () => { started = true; });
  assert.equal(results[0].status, 'rejected');
  assert.equal(started, false);
  assert.deepEqual(await settleMailMutationViews([], controller, async () => { started = true; }), []);
});
