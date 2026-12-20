import assert from 'node:assert/strict';
import test from 'node:test';
import { queueMailPreview } from '../../app/frontend/src/features/mail/mail-preview-queue.ts';

test('mail preview work shares a two-job budget and cancelled queued jobs never start', async () => {
  const controller = new AbortController();
  const queued = new AbortController();
  const seen = [];
  let finishOne;
  let finishTwo;
  const first = queueMailPreview(controller.signal, () => {
    seen.push('one');
    return new Promise((resolve) => { finishOne = resolve; });
  });
  const second = queueMailPreview(controller.signal, () => {
    seen.push('two');
    return new Promise((resolve) => { finishTwo = resolve; });
  });
  const discarded = queueMailPreview(queued.signal, async () => seen.push('cancelled'));
  const last = queueMailPreview(controller.signal, async () => seen.push('four'));
  await Promise.resolve();
  assert.deepEqual(seen, ['one', 'two']);
  queued.abort();
  await assert.rejects(discarded, { name: 'AbortError' });
  finishTwo();
  await last;
  assert.deepEqual(seen, ['one', 'two', 'four']);
  finishOne();
  await Promise.all([first, second]);
});
