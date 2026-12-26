import assert from 'node:assert/strict';
import test from 'node:test';
import { createCdpFixtureTasks } from '../browser/cdp-fixture-tasks.mjs';

test('close waits for an admitted CDP reply and stops admitting new events', async () => {
  const group = createCdpFixtureTasks();
  let release;
  const events = [];
  group.run(async () => {
    await new Promise(resolve => { release = resolve; });
    events.push('reply');
  });
  await Promise.resolve();
  const drained = group.drain().then(() => events.push('close'));
  group.run(() => events.push('unexpected'));
  await Promise.resolve();
  assert.deepEqual(events, []);
  release();
  await drained;
  assert.deepEqual(events, ['reply', 'close']);
});

test('an unexpected CDP failure still fails the fixture after scenario assertions', async () => {
  const group = createCdpFixtureTasks();
  const error = new Error('CDP WebSocket closed');
  group.run(async () => { throw error; });
  await assert.rejects(group.drain(), err => err === error);
});
