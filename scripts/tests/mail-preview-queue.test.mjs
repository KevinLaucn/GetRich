import assert from 'node:assert/strict';
import test from 'node:test';
import { createImageQueue } from '../../app/frontend/src/lib/image-queue.ts';
import {
  queueMailContactPicture,
  queueMailInlineImage,
  queueMailPreview,
} from '../../app/frontend/src/features/mail/mail-preview-queue.ts';

test('opening a queued chat participant is bounded even if cancelled IPC calls keep running', async () => {
  const queue = createImageQueue(2, true);
  const old = new AbortController();
  const fresh = new AbortController();
  const blocked = Promise.withResolvers();
  const started = [];
  const work = ['a', 'b', 'c', 'd', 'e'].map((id, i) =>
    queue(i < 2 ? old.signal : fresh.signal, () => {
      started.push(id);
      return blocked.promise;
    }, false, id));
  await Promise.resolve();
  old.abort();
  queue.select('d');
  queue.select('e');
  await Promise.resolve();
  assert.deepEqual(started, ['a', 'b', 'd']);
  blocked.resolve();
  await Promise.all(work);
  assert.equal(started[3], 'e');
  assert.equal(started[4], 'c');
});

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

test('switching away from a mailbox does not strand newer avatars or delay a body preview', { timeout: 1000 }, async () => {
  const active = new AbortController();
  const old = new AbortController();
  const fresh = new AbortController();
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const started = [];
  const firstRead = queueMailContactPicture(active.signal, () => {
    started.push('old-active-one');
    return first.promise;
  });
  const secondRead = queueMailContactPicture(active.signal, () => {
    started.push('old-active-two');
    return second.promise;
  });
  const oldReads = Promise.allSettled([
    queueMailContactPicture(old.signal, async () => { started.push('discarded-one'); }),
    queueMailContactPicture(old.signal, async () => { started.push('discarded-two'); }),
  ]);
  old.abort();
  const freshRead = queueMailContactPicture(fresh.signal, async () => {
    started.push('new-avatar');
    return 'avatar';
  });
  const previewRead = queueMailPreview(fresh.signal, async () => {
    started.push('body-preview');
    return 'preview';
  });
  try {
    const discarded = await oldReads;
    assert.deepEqual(discarded.map((result) => [result.status, result.reason?.name]), [
      ['rejected', 'AbortError'],
      ['rejected', 'AbortError'],
    ]);
    assert.equal(await previewRead, 'preview');
    assert.deepEqual(started, ['old-active-one', 'old-active-two', 'body-preview']);
    first.resolve();
    second.resolve();
    assert.equal(await freshRead, 'avatar');
    assert.deepEqual(started, ['old-active-one', 'old-active-two', 'body-preview', 'new-avatar']);
  } finally {
    fresh.abort();
    first.resolve();
    second.resolve();
    await Promise.allSettled([firstRead, secondRead, freshRead, previewRead]);
  }
});

test('an avatar cancelled after reserving a slot but before dispatch does not call its transport', async () => {
  const cancelled = new AbortController();
  let transportCalls = 0;
  const read = queueMailContactPicture(cancelled.signal, async () => { ++transportCalls; });
  cancelled.abort();
  await assert.rejects(read, { name: 'AbortError' });
  assert.equal(transportCalls, 0);
  assert.equal(await queueMailContactPicture(new AbortController().signal, async () => 'next'), 'next');
});

test('visible body images take the next shared slot ahead of optional attachment tiles', { timeout: 1000 }, async () => {
  const signal = new AbortController().signal;
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const started = [];
  const a = queueMailPreview(signal, () => { started.push('a'); return first.promise; });
  const b = queueMailPreview(signal, () => { started.push('b'); return second.promise; });
  const queuedTile = queueMailPreview(signal, async () => { started.push('tile'); });
  const foreground = queueMailInlineImage(signal, async () => { started.push('inline'); });
  try {
    await Promise.resolve();
    assert.deepEqual(started, ['a', 'b']);
    first.resolve();
    await foreground;
    assert.deepEqual(started, ['a', 'b', 'inline']);
  } finally {
    first.resolve();
    second.resolve();
    await Promise.all([a, b, queuedTile, foreground]);
  }
});
