import assert from 'node:assert/strict';
import test from 'node:test';
import { createNylasMailApi } from '../../app/backend/legacy-node/src/modules/integrations/nylas-mail-api.mjs';

const id = (value) => '709e1111-0000-4000-8000-' + String(value).padStart(12, '0');
const settings = { applicationId: 'fixture-app', region: 'us', accounts: [
  { id: 'fixture-grant', provider: 'google', email: 'mail@example.test' },
  { id: 'other-grant', provider: 'google', email: 'other@example.test' },
] };
const now = () => 1_782_000_000_000;
const fresh = new Date(now()).toISOString();
const row = (msg) => ({
  id: msg, thread_id: 'provider-thread', date: 1781999999,
  from: [{ email: 'buyer@example.test' }], subject: 'Fixture', unread: true, starred: false,
});
const listItem = (n) => ({
  localId: id(n), providerId: 'private-' + n, date: 1781999999, sortAt: fresh,
  subject: 'Fixture', participantLists: [[{ email: 'a@example.test' }], [{email:'A@example.test'}], null],
  count: 2, unread: true, starred: false, hasAttachments: false,
});
const options = {
  store: {
    read: async () => settings,
    resolveThread: async (ref) => ref === id(1)
      ? { grant_ref: 'fixture-grant', external_id: 'provider-thread' } : null,
  },
  now,
};
const get = (reader, path, params) => reader('/mail/' + path, new URLSearchParams(params));
const unavailable = () => { throw new Error('unexpected provider request'); };

test('list, deep link, metadata, and cached body use the scoped archive with no provider', async () => {
  const calls = [];
  const reader = createNylasMailApi({ ...options,
    client: { inboxThreads: unavailable, thread: unavailable, threadMessages: unavailable, message: unavailable, folders: unavailable },
    archive: {
      listThreads: async (_settings, account, view, before) => {
        calls.push([account.id, view, before]);
        return before ? [listItem(16)] : Array.from({ length: 16 }, (_, i) => listItem(i + 1));
      },
      threadPage: async () => ({ syncedAt: fresh, messages: [row('cached')] }),
      read: async () => ({ ...row('cached'), body: '<p>Saved</p>' }),
    },
  });
  const { accounts: [a, b] } = await get(reader, 'accounts');
  const page = await get(reader, 'inbox', { account: a.id, view: 'inbox' });
  assert.equal(page.source, 'archive');
  assert.equal(page.threads.length, 15);
  assert.equal(page.threads[0].participants.length, 1);
  assert.doesNotMatch(JSON.stringify(page), /private-/);
  const more = await get(reader, 'inbox', { account: a.id, view: 'inbox', cursor: page.nextCursor });
  assert.deepEqual(calls[1], ['fixture-grant', 'inbox', { sortAt: fresh, localId: id(15) }]);
  assert.deepEqual(more.threads.map((thread) => thread.id), [id(16)]);
  await assert.rejects(get(reader, 'inbox', { account: b.id, view: 'inbox', cursor: page.nextCursor }), { code: 'mail_cursor_expired' });
  await assert.rejects(get(reader, 'inbox', { account: a.id, view: 'sent', cursor: page.nextCursor }), { code: 'mail_cursor_expired' });
  const route = await get(reader, 'thread-route', { thread: id(1) });
  assert.equal(route.account, a.id);
  assert.equal(route.thread.unread, true);
  await assert.rejects(get(reader, 'thread', { account: b.id, thread: id(1) }), { code: 'provider_not_found' });
  const detail = await get(reader, 'thread', { account: a.id, thread: id(1) });
  assert.equal(detail.source, 'archive');
  assert.equal(detail.refreshing, undefined);
  const body = await get(reader, 'message', { account: a.id, thread: id(1), message: detail.messages[0].id });
  assert.equal(body.message.body, '<p>Saved</p>');
});

test('stale detail returns first, dedupes its background delta, and fetches only missing body on demand', async () => {
  const local = [row('old')];
  const bodies = new Map();
  let metadataCalls = 0;
  let bodyCalls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const reader = createNylasMailApi({ ...options,
    archive: {
      threadPage: async () => ({ syncedAt: null, messages: [...local] }),
      read: async (_s, _a, _t, ref) => bodies.get(ref),
      write: async (_s, _a, incoming) => {
        if (typeof incoming.body === 'string') bodies.set(incoming.id, incoming);
        if (!local.some((item) => item.id === incoming.id)) local.unshift(incoming);
      },
    },
    client: {
      async threadMessages(_s, _a, thread, _token, { metadataOnly }) {
        assert.equal(thread, 'provider-thread');
        assert.equal(metadataOnly, true);
        metadataCalls++;
        await gate;
        return { data: [row('new'), { ...row('wrong'), thread_id: 'different-thread' }] };
      },
      async message(_s, _a, ref) {
        assert.equal(ref, 'new');
        bodyCalls++;
        return { data: { ...row('new'), body: '<p>New body</p>' } };
      },
    },
  });
  const { accounts: [a] } = await get(reader, 'accounts');
  const params = { account: a.id, thread: id(1) };
  const before = await get(reader, 'thread', params);
  assert.equal(before.refreshing, true);
  assert.equal(before.messages.length, 1);
  assert.equal((await get(reader, 'thread', params)).refreshing, true);
  assert.equal(bodyCalls, 0);
  assert.equal(metadataCalls, 1);
  release();
  await new Promise(setImmediate);
  const after = await get(reader, 'thread', params);
  assert.equal(after.refreshing, undefined);
  assert.equal(after.messages.length, 2);
  const query = { ...params, message: after.messages[0].id };
  assert.equal((await get(reader, 'message', query)).message.body, '<p>New body</p>');
  assert.equal((await get(reader, 'message', query)).message.body, '<p>New body</p>');
  assert.equal(bodyCalls, 1);
  assert.equal(metadataCalls, 1);
});

test('incomplete or unmapped lists fall back, while a complete empty list does not', async () => {
  let ready = false;
  let calls = 0;
  const reader = createNylasMailApi({ ...options,
    archive: { listThreads: async () => ready ? [] : null },
    client: { inboxThreads: async () => { calls++; return { data: [] }; } },
  });
  const { accounts: [a] } = await get(reader, 'accounts');
  const query = { account: a.id, view: 'all' };
  assert.equal((await get(reader, 'inbox', query)).source, undefined);
  ready = true;
  assert.deepEqual(await get(reader, 'inbox', query), { source: 'archive', threads: [], nextCursor: null });
  assert.equal(calls, 1);
});
