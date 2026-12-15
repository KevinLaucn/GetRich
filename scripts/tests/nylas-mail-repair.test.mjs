import assert from 'node:assert/strict';
import test from 'node:test';
import { createNylasClient, NylasError } from '../../app/backend/legacy-node/src/integrations/nylas/client.mjs';
import { createNylasMailSync } from '../../app/backend/legacy-node/src/modules/integrations/nylas-mail-sync.mjs';

const hour = 3_600_000;
const clock = Date.parse('2026-12-14T00:00:00Z');
const account = { id: 'mailbox-a', provider: 'google' };
const settings = { applicationId: 'repair-fixture', region: 'us' };
const message = (id) => ({
  id,
  thread_id: 'same-subject-thread-' + id,
  subject: 'Same subject',
  body: '',
});

function fixture(client, { provider = 'google', records = new Map() } = {}) {
  const checkpoints = new Map();
  const writes = [];
  const initial = {
    lastFullAt: new Date(clock - 2 * hour).toISOString(),
    lastRunAt: new Date(clock - 5 * 60_000).toISOString(),
    lastCompletedAt: new Date(clock - 2 * hour).toISOString(),
  };
  const archive = {
    claim: async (_s, a) => structuredClone(checkpoints.get(a.id) ?? initial),
    commit: async (_s, a, _lease, cp) => checkpoints.set(a.id, structuredClone(cp)),
    existing: async (_s, a, ids) =>
      new Set(
        ids.filter((id) => {
          const row = records.get(a.id + ':' + id);
          return row && typeof row.body === 'string' && !row.deleted;
        }),
      ),
    write: async (_s, a, row) => {
      writes.push([a.id, row.id]);
      records.set(a.id + ':' + row.id, { ...row, deleted: false });
    },
    markMissing: assert.fail,
    missing: assert.fail,
  };
  const a = { ...account, provider };
  return {
    records,
    checkpoints,
    writes,
    initial,
    // Re-create the process between every step; all continuation state must be persisted.
    step: (who = a) =>
      createNylasMailSync({ archive, client, store: {}, now: () => clock }).runPage(settings, who),
  };
}

test('repair lists IDs without a time filter, including folder support and resumable cursors', async () => {
  let url;
  const client = createNylasClient(async (input) => {
    url = new URL(input);
    return Response.json({ data: [] });
  });
  await client.archiveMessageIds({ region: 'us', apiKey: 'fixture' }, 'mailbox/a', {
    cursor: 'page2',
    folder: 'all-mail',
  });
  assert.equal(url.pathname, '/v3/grants/mailbox%2Fa/messages');
  assert.equal(url.searchParams.get('select'), 'id');
  assert.equal(url.searchParams.get('limit'), '200');
  assert.equal(url.searchParams.get('page_token'), 'page2');
  assert.equal(url.searchParams.get('in'), 'all-mail');
  assert.equal(url.searchParams.get('query_imap'), 'true');
  assert.ok(!url.searchParams.has('received_after'));
});

test('repair only fetches missing records/bodies, deduplicates pages, and isolates mailboxes', async () => {
  const records = new Map([
    ['mailbox-a:complete', message('complete')],
    ['mailbox-a:body-lost', { ...message('body-lost'), body: undefined }],
    ['mailbox-a:deleted-locally', { ...message('deleted-locally'), deleted: true }],
    ['mailbox-b:entire-row-lost', message('entire-row-lost')],
  ]);
  const calls = [];
  const f = fixture(
    {
      archiveMessageIds: async (_s, grant, { cursor, receivedAfter }) => {
        assert.equal(receivedAfter, undefined);
        return cursor
          ? { data: [{ id: 'complete' }, { id: 'entire-row-lost' }] }
          : {
              data: [
                'complete',
                'body-lost',
                'entire-row-lost',
                'entire-row-lost',
                'deleted-locally',
                'gone-upstream',
              ].map((id) => ({ id })),
              next_cursor: 'page2',
            };
      },
      archiveMessages: assert.fail,
      message: async (_s, grant, id) => {
        calls.push([grant, id]);
        if (id === 'gone-upstream') throw new NylasError('provider_not_found');
        return { data: message(id) };
      },
    },
    { records },
  );
  for (let i = 0; i < 6 && f.checkpoints.get(account.id)?.state !== 'complete'; i++) await f.step();
  assert.deepEqual(
    calls,
    ['body-lost', 'entire-row-lost', 'deleted-locally', 'gone-upstream'].map((id) => [
      'mailbox-a',
      id,
    ]),
  );
  assert.deepEqual(f.writes, calls.slice(0, 3));
  assert.equal(f.records.get('mailbox-b:entire-row-lost').body, '');
  assert.equal(f.records.has('mailbox-a:gone-upstream'), false);
  const cp = f.checkpoints.get(account.id);
  assert.equal(cp.state, 'complete');
  assert.equal(cp.lastRunAt, f.initial.lastRunAt);
  assert.equal(cp.lastFullAt, f.initial.lastFullAt);
  assert.equal(cp.lastRepairAt, new Date(clock).toISOString());
  assert.equal(cp.cursor, undefined);
});

test('partial page retry skips already repaired IDs and keeps detail batches within the lease', async () => {
  let fail = true;
  const calls = [];
  const ids = Array.from({ length: 23 }, (_, i) => String(i));
  const f = fixture({
    archiveMessageIds: async () => ({ data: ids.map((id) => ({ id })) }),
    message: async (_s, _a, id) => {
      calls.push(id);
      if (id === '1' && fail) {
        fail = false;
        throw new NylasError('provider_limit', '2');
      }
      return { data: message(id) };
    },
  });
  await f.step();
  await f.step();
  assert.equal(f.checkpoints.get(account.id).state, 'retrying');
  assert.equal(f.checkpoints.get(account.id).repairRefs.length, 23);
  await f.step();
  assert.equal(f.checkpoints.get(account.id).repairRefs.length, 13);
  assert.equal(f.writes.length, 10);
  await f.step();
  assert.equal(f.writes.length, 20);
  await f.step();
  await f.step();
  assert.equal(f.writes.length, 23);
  assert.equal(calls.filter((id) => id === '0').length, 1);
  assert.equal(new Set(f.writes.map(([, id]) => id)).size, 23);
  assert.equal(f.checkpoints.get(account.id).state, 'complete');
});

test('IMAP duplicate folder membership repairs each missing body only once', async () => {
  const calls = [];
  const f = fixture(
    {
      folders: async () => ({ data: [{ id: 'inbox' }, { id: 'archive' }] }),
      archiveMessageIds: async () => ({ data: [{ id: 'shared' }] }),
      message: async (_s, _a, id) => {
        calls.push(id);
        return { data: message(id) };
      },
    },
    { provider: 'imap' },
  );
  for (let i = 0; i < 6 && f.checkpoints.get(account.id)?.state !== 'complete'; i++) await f.step();
  assert.deepEqual(calls, ['shared']);
  assert.equal(f.checkpoints.get(account.id).state, 'complete');
});
