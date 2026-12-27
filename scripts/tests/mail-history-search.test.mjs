import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readMailInbox, readAuthoritativeMailInbox, normalizeMailSearch, mailSearchInputError } from '../../app/frontend/src/services/integrations/mail.ts';

const mailbox = 'a'.repeat(64);
const anotherMailbox = 'b'.repeat(64);
const cursor = 'c'.repeat(64);

test('mail search validates the API UTF-8 byte bound and rejects control characters', () => {
  assert.equal(normalizeMailSearch('  历史  '), '历史');
  assert.equal(mailSearchInputError('历'.repeat(66) + 'ab'), null);
  assert.match(mailSearchInputError('历'.repeat(67)), /太长/);
  assert.match(mailSearchInputError('hi\nthere'), /无效字符/);
});

test('historical mailbox searches query the server, preserve term on continuation and isolate the next query', async (t) => {
  const requests = [];
  const makeThread = (label) => ({
    id: createHash('sha256').update(label).digest('hex'), subject: label, snippet: '',
    starred: false, unread: false, participants: [], hasAttachments: false, timestamp: null, count: null,
  });
  const unrelated = Array.from({ length: 50 }, (_, index) => makeThread(`unrelated-${index}`));
  const older = Array.from({ length: 51 }, (_, index) => makeThread(`older-${index}`));
  t.mock.method(globalThis, 'fetch', async (request) => {
    const params = new URL(request.url, 'http://localhost').searchParams;
    const search = params.get('search');
    const next = params.get('cursor');
    requests.push(Object.fromEntries(params));
    if (params.get('account') === anotherMailbox) return Response.json({ threads: [], nextCursor: null });
    if (search === '历史') return Response.json({ threads: next ? older.slice(50) : older.slice(0, 50), nextCursor: next ? null : cursor });
    if (search === 'other') return Response.json({ threads: [], nextCursor: null });
    return Response.json({ threads: unrelated, nextCursor: cursor });
  });
  const normal = await readMailInbox(mailbox);
  assert.equal(normal.threads.length, 50);
  const first = await readMailInbox(mailbox, null, undefined, 'inbox', '  历史  ');
  const tail = await readMailInbox(mailbox, first.nextCursor, undefined, 'inbox', '历史');
  assert.deepEqual([...first.threads, ...tail.threads].map(({ id }) => id), older.map(({ id }) => id));
  assert.equal(tail.nextCursor, null);
  assert.equal((await readMailInbox(mailbox, null, undefined, 'inbox', 'other')).threads.length, 0);
  assert.equal((await readAuthoritativeMailInbox(anotherMailbox, 'inbox', null, undefined, '历史')).threads.length, 0);
  assert.equal(requests[0].search, undefined);
  assert.deepEqual(requests.slice(1).map(({ account, search, cursor }) => [account, search, cursor]), [
    [mailbox, '历史', undefined], [mailbox, '历史', cursor], [mailbox, 'other', undefined], [anotherMailbox, '历史', undefined],
  ]);
});

test('aborting a historical search prevents retries and late results from being accepted', async (t) => {
  let release;
  let calls = 0;
  let observed;
  const controller = new AbortController();
  t.mock.method(globalThis, 'fetch', async (request) => {
    calls++;
    observed = request.signal;
    return new Promise((resolve) => { release = () => resolve(Response.json({ threads: [], nextCursor: null })); });
  });
  const pending = readMailInbox(mailbox, null, controller.signal, 'inbox', 'old');
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  controller.abort();
  assert.equal(observed.aborted, true);
  release();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(calls, 1);
});
