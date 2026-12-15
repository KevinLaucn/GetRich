import assert from 'node:assert/strict';
import test from 'node:test';
import { NylasError, createNylasClient } from '../../app/backend/legacy-node/src/integrations/nylas/client.mjs';
import { archiveMessageRow } from '../../app/backend/legacy-node/src/integrations/nylas/mail-archive-store.mjs';
import { createNylasMailSync } from '../../app/backend/legacy-node/src/modules/integrations/nylas-mail-sync.mjs';
import { createNylasMailApi } from '../../app/backend/legacy-node/src/modules/integrations/nylas-mail-api.mjs';

const account = { id: 'synthetic-grant', email: 'account@example.test', provider: 'google' };
const settings = {
  applicationId: 'synthetic-app',
  region: 'us',
  revision: 'r1',
  accounts: [account],
};
const row = (id, data = {}) => ({
  id,
  thread_id: 'synthetic-thread',
  subject: '工作报价',
  from: [{ email: 'buyer@example.test' }],
  attachments: [
    { id: 'pdf-remote', filename: '报价.pdf', size: 42, content_type: 'application/pdf' },
  ],
  ...data,
});

test('incremental cadence uses 30 seconds unless the configured webhook is active with all mail events', async () => {
  const events = ['message.created', 'message.updated', 'message.deleted'];
  for (const [destination, response, expected] of [
    ['', null, 30_000],
    ['destination', { state: 'active', messageEvents: events }, 300_000],
    ['destination', { state: 'failing', messageEvents: events }, 30_000],
    ['destination', { state: 'inactive', messageEvents: events }, 30_000],
    ['destination', { state: 'active', messageEvents: ['message.created'] }, 30_000],
    ['destination', null, 30_000],
  ]) {
    let clock = Date.parse('2026-12-14T00:00:00Z');
    let calls = 0;
    let saved;
    let available = response;
    const sync = createNylasMailSync({
      now: () => clock, store: {}, webhookDestinationId: destination,
      archive: {
        claim: async () => ({ mode: 'incremental', folders: [null], folderIndex: 1, phase: 'listing', runStartedAt: new Date(clock).toISOString() }),
        commit: async (_s, _a, _token, cp) => { saved = cp; },
      },
      client: {
        webhookDestinationStatus: async (_s, id) => {
          assert.equal(id, destination);
          calls++;
          if (!available) throw new Error('unavailable');
          return available;
        },
      },
    });
    await sync.runPage(settings, account);
    assert.equal(Date.parse(saved.nextAt) - clock, expected);
    await sync.runPage(settings, account);
    assert.equal(calls, destination ? 1 : 0, 'destination checks are cached');
    clock += 30_001;
    available = { state: 'failed', messageEvents: events };
    await sync.runPage(settings, account);
    assert.equal(Date.parse(saved.nextAt) - clock, 30_000, 'failed destination falls back to fast polling');
    assert.equal(calls, destination ? 2 : 0);
  }
});

test('repeated incremental pages refresh metadata but download only missing bodies per mailbox', async () => {
  const clock = Date.parse('2026-12-14T00:00:00Z');
  const records = new Map([['a', row('a', { body: 'original' })]]);
  const details = [];
  let saved;
  const sync = createNylasMailSync({
    now: () => clock, store: {},
    archive: {
      claim: async () => saved ?? ({ lastFullAt: new Date(clock).toISOString(), lastRunAt: new Date(clock - 30_000).toISOString() }),
      commit: async (_s, _a, _token, cp) => { saved = cp; },
      existing: async (_s, who, refs) => {
        assert.equal(who.id, account.id);
        return new Set(refs.filter((id) => records.has(id)));
      },
      write: async (_s, _a, value) => records.set(value.id, { ...records.get(value.id), ...value }),
    },
    client: {
      archiveMessages: async (_s, _a, options) => {
        assert.ok(options.receivedAfter > 0);
        return { data: [row('a', { unread: false }), row('b'), row('b')] };
      },
      message: async (_s, _a, id) => {
        details.push(id);
        return { data: row(id, { body: 'new body' }) };
      },
    },
  });
  for (let n = 0; n < 4; n++) await sync.runPage(settings, account);
  assert.deepEqual(details, ['b']);
  assert.equal(records.size, 2);
  assert.equal(records.get('a').body, 'original');
  assert.equal(records.get('a').unread, false);
  assert.equal(saved.state, 'complete');
  assert.equal(Date.parse(saved.nextAt) - clock, 30_000);
});

test('archive uses only metadata/IDs for pagination, and preserves full single-message bodies', async () => {
  const visits = [];
  const client = createNylasClient(async (url) => {
    const parsed = new URL(url);
    visits.push(parsed);
    return Response.json({ data: [] });
  });
  await client.archiveMessages({ ...settings, apiKey: 'synthetic' }, account.id, {
    folder: 'INBOX',
    cursor: 'next',
    receivedAfter: 42,
  });
  assert.equal(visits[0].searchParams.get('query_imap'), 'true');
  assert.equal(visits[0].searchParams.get('in'), 'INBOX');
  assert.equal(visits[0].searchParams.get('received_after'), '42');
  assert.ok(!visits[0].searchParams.get('select').split(',').includes('body'));
  const original = '<p>' + '原创邮件'.repeat(180_000) + '</p>';
  const fields = archiveMessageRow(
    row('synthetic', {
      body: original,
      bcc: [{ email: 'Billing@example.test' }],
      attachments: [
        {
          id: 'remote-ref',
          filename: '报价.pdf',
          content_type: 'application/pdf',
          size: 42,
          bytes: 'should-never-be-stored',
          content_id: '<id@example.test>',
        },
      ],
    }),
    account,
  );
  assert.equal(fields.body, original);
  assert.equal(fields.bcc[0].email, 'Billing@example.test');
  assert.equal(fields.attachments[0].content_id, 'id@example.test');
  assert.equal(fields.attachments[0].bytes, undefined);
});

test('persisted page, backoff, reconciliation guarded by detail GET, and first completion are separate', async () => {
  let save = {};
  const cached = new Map();
  const checked = new Set();
  const detailCalls = [];
  let fail = true;
  let clock = Date.parse('2026-01-02T00:00:00Z');
  const archive = {
    claim: async () => ({ ...save }),
    commit: async (_settings, _account, _lease, cp) => {
      save = cp;
    },
    status: async () => ({ ...save, syncedCount: cached.size }),
    existing: async (_s, _a, ids) => new Set(ids.filter((id) => cached.has(id))),
    write: async (_s, _a, record, _observed, sweep) => {
      if (sweep) checked.add(record.id);
      cached.set(record.id, { ...cached.get(record.id), ...record });
    },
    missing: async () => ['gone', 'old'].filter((id) => !checked.has(id)),
    markMissing: async (_s, _a, id) => {
      checked.add(id);
    },
  };
  const client = {
    async archiveMessages(_settings, _account, { cursor }) {
      if (!cursor) return { data: [row('a')], next_cursor: 'second-page' };
      if (fail) {
        fail = false;
        throw new NylasError('provider_limit', '90');
      }
      return { data: [row('a', { starred: true }), row('b')] };
    },
    async message(_settings, _grant, id) {
      detailCalls.push(id);
      if (id === 'gone') throw new NylasError('provider_not_found');
      return { data: row(id, { body: '<p>Original</p>' }) };
    },
    async downloadAttachment() {
      throw new Error('Sync never downloads attachment bodies');
    },
  };
  const create = () => createNylasMailSync({ archive, client, store: {}, now: () => clock });
  await create().runPage(settings, account);
  assert.equal(save.cursor, 'second-page');
  await create().runPage(settings, account); // restart between calls
  assert.equal(save.state, 'retrying');
  assert.equal(Date.parse(save.nextAt) - clock, 90_000);
  assert.equal(save.cursor, 'second-page');
  clock += 90_000;
  await create().runPage(settings, account);
  for (let i = 0; i < 3; i++) await create().runPage(settings, account);
  assert.deepEqual(detailCalls, ['a', 'b', 'gone', 'old']);
  assert.deepEqual([...checked], ['a', 'b', 'gone', 'old']);
  assert.equal(cached.get('a').starred, true);
  assert.equal(cached.get('a').body, '<p>Original</p>');
  assert.equal((await create().status(settings, account)).state, 'complete');
  assert.ok(save.lastCompletedAt);
  assert.equal(save.cursor, undefined);
});

test('the reader caches the body before projection and regular attachment download is grant/message scoped', async () => {
  const other = { ...account, id: 'other-grant' };
  const stored = new Map();
  const original = row('msg', { body: '<p>' + '中'.repeat(530_000) + '</p>' });
  let providerDetailCalls = 0;
  const sync = {
    archive: {
      read: async (_s, a, _thread, msg) => stored.get(a.id + ':' + msg),
      write: async (_s, a, msg) => {
        stored.set(a.id + ':' + msg.id, msg);
      },
    },
    status: async () => ({
      state: 'running',
      syncedCount: 0,
      totalCount: null,
      lastCompletedAt: null,
    }),
  };
  const reader = createNylasMailApi({
    sync,
    now: Date.now,
    store: { read: async () => ({ ...settings, accounts: [account, other] }) },
    client: {
      inboxThreads: async () => ({ data: [{ id: 'synthetic-thread' }] }),
      threadMessages: async (_s, _a, _t, _cursor, options) => {
        assert.ok(options.metadataOnly);
        return { data: [row('msg')] };
      },
      message: async () => {
        providerDetailCalls++;
        return { data: original };
      },
      downloadAttachment: async (_s, grant, msg, attachment) => {
        assert.equal(grant, account.id);
        assert.equal(msg, 'msg');
        assert.equal(attachment, 'pdf-remote');
        return Buffer.from('synthetic file content');
      },
    },
  });
  const get = (route, params) => reader('/mail/' + route, new URLSearchParams(params));
  const {
    accounts: [a, b],
  } = await get('accounts');
  const {
    threads: [thread],
  } = await get('inbox', { account: a.id, view: 'all' });
  const {
    messages: [message],
  } = await get('thread', { account: a.id, thread: thread.id });
  const query = { account: a.id, thread: thread.id, message: message.id };
  assert.equal((await get('message', query)).message.truncated, true);
  assert.equal(stored.get(account.id + ':msg').body, original.body);
  await get('message', query);
  assert.equal(providerDetailCalls, 1);
  const download = { ...query, attachment: message.attachments[0].id };
  assert.deepEqual(await get('attachment', download), {
    bytes: Buffer.from('synthetic file content'),
    filename: '报价.pdf',
  });
  await assert.rejects(get('attachment', { ...download, account: b.id }), {
    code: 'mail_cursor_expired',
  });
  await assert.rejects(get('attachment', { ...download, attachment: 'f'.repeat(64) }), {
    code: 'provider_not_found',
  });
});

test('sync status shares the complete provider count without blocking the UI or using a partial count', async () => {
  const google = { ...account, provider: 'google' };
  const imap = { ...account, id: 'imap-fixture', provider: 'imap' };
  let calls = 0;
  let release;
  const waitForPage = new Promise((resolve) => { release = resolve; });
  let status = { state: 'running', syncedCount: 1, lastCompletedAt: null };
  const reader = createNylasMailApi({
    now: Date.now,
    sync: { status: async () => status },
    store: { read: async () => ({ ...settings, accounts: [google, imap] }) },
    client: {
      messageIds: async (_settings, grant, next) => {
        assert.equal(grant, google.id);
        calls++;
        if (!next) return { data: [{ id: 'first' }], next_cursor: 'page-two' };
        await waitForPage;
        return { data: [{ id: 'first' }, { id: 'second' }] };
      },
    },
  });
  const get = (route, params) => reader('/mail/' + route, new URLSearchParams(params));
  const { accounts: [a, b] } = await get('accounts');
  const params = { account: a.id };
  assert.equal((await get('sync-status', params)).totalCount, null);
  assert.equal((await get('sync-status', params)).totalCount, null);
  assert.equal((await get('sync-status', { account: b.id })).totalCount, null);
  release();
  assert.equal((await get('total-count', params)).totalCount, 2);
  assert.equal((await get('sync-status', params)).totalCount, 2);
  assert.equal(calls, 2);
  status = { ...status, syncedCount: 3 };
  assert.equal((await get('sync-status', params)).totalCount, null);
  status = { ...status, state: 'complete', lastCompletedAt: '2026-01-01T00:00:00Z' };
  assert.equal((await get('sync-status', params)).totalCount, 3);
});
