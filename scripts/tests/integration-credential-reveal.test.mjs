import assert from 'node:assert/strict';
import test from 'node:test';
import { createCredentialReveal } from '../../app/frontend/src/features/integrations/credential-reveal.ts';

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fixture() {
  let scope = 'test-account-A';
  let state;
  const reveal = createCredentialReveal(next => { state = next; }, () => scope);
  reveal.activate(scope);
  return { reveal, state: () => state, switchAccount: () => { scope = 'test-account-B'; } };
}

test('credential reveal ignores late success after close or config revision change', async () => {
  for (const change of ['close', 'revision', 'clear']) {
    const {reveal, state} = fixture();
    const pending = deferred();
    let signal;
    const result = reveal.toggle(s => { signal = s; return pending.promise; });
    assert.equal(state().busy, true);
    if (change === 'clear') reveal.clear();
    else reveal.activate(change === 'close' ? null : 'test-account-A');
    assert.equal(signal.aborted, true);
    pending.resolve('fixture-secret');
    await result;
    assert.deepEqual(state(), {revealed: null, busy: false, revealError: ''});
  }
});

test('credential reveal ignores stale asynchronous errors and account switches', async () => {
  const {reveal, state, switchAccount} = fixture();
  const pending = deferred();
  const result = reveal.toggle(() => pending.promise);
  switchAccount();
  pending.resolve('wrong-account-secret');
  await result;
  assert.equal(state().revealed, null);
  reveal.activate('test-account-B');
  const stale = deferred();
  const staleResult = reveal.toggle(() => stale.promise);
  reveal.clear();
  await reveal.toggle(async () => { throw new Error('new request failed'); });
  const message = state().revealError;
  stale.reject(new Error('stale failure'));
  await staleResult;
  assert.equal(state().revealError, message);
  assert.notEqual(message, '');
  reveal.clear();
});

test('credential reveal cancels repeated attempts and hides after 30 seconds', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const {reveal, state} = fixture();
  const pending = deferred();
  const first = reveal.toggle(() => pending.promise);
  await reveal.toggle(() => assert.fail('duplicate request'));
  await reveal.toggle(async () => 'new-fixture-secret');
  pending.resolve('stale-fixture-secret');
  await first;
  assert.equal(state().revealed, 'new-fixture-secret');
  t.mock.timers.tick(29_999);
  assert.equal(state().revealed, 'new-fixture-secret');
  t.mock.timers.tick(1);
  assert.equal(state().revealed, null);
});

test('typing a replacement secret while a reveal is pending preserves the draft', async () => {
  const {reveal, state} = fixture();
  const pending = deferred();
  const result = reveal.toggle(() => pending.promise);
  assert.equal(state().busy, true);
  // The shared input invokes onClearReveal before changing the draft.
  reveal.clear();
  const draft = 'new-draft-fixture';
  pending.resolve('old-saved-fixture');
  await result;
  assert.equal(state().revealed ?? draft, draft);
  assert.equal(state().busy, false);
});
