import assert from 'node:assert/strict';
import test from 'node:test';
import { QueryClient } from '@tanstack/react-query';
import { canAppendHistory, readChatPage } from '../../app/frontend/src/services/chat/pagination.ts';

const pageChanged = { code: 'inbox_page_changed', status: 409 };
const conversations = (nextCursor, items = ['thread']) => ({ items, hasMore: !!nextCursor, nextCursor });
const messages = (nextCursor, messages = ['message']) => ({ messages, nextCursor });

test('a late history page cannot clear an invalidation while the withdrawn message is still in the head', async () => {
  const client = new QueryClient();
  const key = ['social', 'connectionMessages', 'instagram', 'thread'];
  const base = client.setQueryData(key, {
    messages: ['withdrawn'],
    cursor: 'A',
    historyEpoch: 'old',
  });
  assert.ok(canAppendHistory(base, client.getQueryState(key)));
  const pending = readChatPage(
    async () => ({ ...messages(null, ['older']), historyEpoch: 'old' }),
    base,
  );
  await client.invalidateQueries({ queryKey: key, refetchType: 'none' });
  const { page } = await pending;
  if (canAppendHistory(base, client.getQueryState(key))) {
    client.setQueryData(key, { ...base, messages: [...page.messages, ...base.messages] });
  }
  assert.equal(client.getQueryState(key).isInvalidated, true);
  client.setQueryData(key, { ...base, messages: [], historyEpoch: 'new' });
  assert.equal(canAppendHistory(base, client.getQueryState(key)), false);
  client.clear();
});

for (const [label, envelope] of [['conversations', conversations], ['history', messages]]) {
  test(`chat ${label} catches non-adjacent repeated cursors without poisoning a retry or fresh chain`, async () => {
    const head = await readChatPage(async () => envelope('A'));
    const second = await readChatPage(async (cursor) => {
      assert.equal(cursor, 'A');
      return envelope('B');
    }, head.progress);
    await assert.rejects(readChatPage(async () => envelope('A'), second.progress), pageChanged);
    await assert.rejects(readChatPage(async () => envelope('B'), second.progress), pageChanged);
    assert.deepEqual(second.progress, { cursor: 'B', seenCursors: ['A'], loadedOlder: true });
    const terminal = await readChatPage(async () => envelope(null), second.progress);
    assert.equal(terminal.progress.cursor, null);
    const refreshed = await readChatPage(async () => envelope('A'));
    assert.deepEqual(refreshed.progress, head.progress);
  });

  test(`chat ${label} crosses empty pages while preserving the first response and all visited cursors`, async () => {
    const metadata = label === 'history' ? { replyWindow: { state: 'closed' } } : { unreadCounts: { older: 0 } };
    const first = { ...envelope('empty', []), ...metadata };
    const final = envelope('tail');
    const calls = [];
    const page = await readChatPage(async (cursor) => {
      calls.push(cursor);
      if (!cursor) return first;
      return cursor === 'empty' ? envelope('visible', []) : final;
    });
    assert.deepEqual(calls, [undefined, 'empty', 'visible']);
    assert.equal(page.first, first);
    assert.equal(page.page, final);
    assert.deepEqual(page.progress, { cursor: 'tail', seenCursors: ['empty', 'visible'], loadedOlder: false });
    await assert.rejects(readChatPage(async () => envelope('empty'), page.progress), pageChanged);
  });

  test(`chat ${label} bounds empty-page requests and keeps an advancing continuation`, async () => {
    let count = 0;
    const result = await readChatPage(async () => envelope(String(++count), []));
    assert.equal(count, 3);
    assert.equal(result.progress.cursor, '3');
    const tail = await readChatPage(async (cursor) => {
      assert.equal(cursor, '3');
      return envelope(null);
    }, result.progress);
    assert.equal(tail.progress.loadedOlder, true);
    assert.equal(tail.progress.cursor, null);
  });
}

test('a missing continuation is a page change and an upstream error never triggers a retry', async () => {
  await assert.rejects(readChatPage(async () => ({ hasMore: true, items: [] })), pageChanged);
  const denied = Object.assign(new Error('Access denied'), { code: 'chat_permission_denied' });
  let calls = 0;
  await assert.rejects(readChatPage(async () => {
    if (++calls === 1) return messages('empty', []);
    throw denied;
  }), denied);
  assert.equal(calls, 2);
});
