import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { navigateDocument } from '../browser/document-ready.mjs';

test('waits for the new parsed document instead of matching the old page or null body', async () => {
  const states = [
    { performance: { timeOrigin: 100 }, document: { readyState: 'complete', body: {} } },
    { performance: { timeOrigin: 200 }, document: { readyState: 'loading', body: null } },
    { performance: { timeOrigin: 200 }, document: { readyState: 'interactive', body: {} } },
  ];
  let count = 0;
  const calls = [];
  await navigateDocument(async (...args) => { calls.push(args); return {}; }, async expression => {
    if (expression === 'performance.timeOrigin') return 100;
    return vm.runInNewContext(expression, states[count++]);
  }, 'http://127.0.0.1:1234/member', { timeoutMs: 1000, pollMs: 5 });
  assert.equal(count, 3);
  assert.deepEqual(calls, [['Page.navigate', { url: 'http://127.0.0.1:1234/member' }]]);
});
test('reload requires fresh document and only tolerates navigation context errors', async () => {
  let count = 0;
  await navigateDocument(async method => { assert.equal(method, 'Page.reload'); }, async expression => {
    if (expression === 'performance.timeOrigin') return 100;
    if (++count === 1) throw Error('Execution context was destroyed');
    return true;
  }, undefined, { timeoutMs: 1000, pollMs: 5 });
  assert.equal(count, 2);
  await assert.rejects(navigateDocument(async () => ({}), async expression => {
    if (expression === 'performance.timeOrigin') return 100;
    throw Error('unexpected application failure');
  }, undefined), /unexpected application failure/);
});
test('actual navigation errors and missing document fail rather than pass silently', async () => {
  await assert.rejects(navigateDocument(async () => ({errorText: 'net::ERR_CONNECTION_REFUSED'}), async () => 100, 'http://127.0.0.1:1234/'), /ERR_CONNECTION_REFUSED/);
  await assert.rejects(navigateDocument(async () => ({}), async expression => expression === 'performance.timeOrigin' ? 100 : false, undefined, {timeoutMs: 30, pollMs: 5}), /New document did not become ready/);
});
