import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createNylasLocalHandler } from '../../app/backend/legacy-node/src/modules/integrations/nylas-local.mjs';
import { createNylasMailSync } from '../../app/backend/legacy-node/src/modules/integrations/nylas-mail-sync.mjs';

test('manual resync is a scoped same-origin POST and never invokes provider mail mutations', async (t) => {
  const accounts = [{ id: 'private-grant', email: 'fixture@example.test', provider: 'google' }];
  const calls = [];
  let handler;
  const server = createServer((req, res) => void handler(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const options = {
    origin,
    acceptPeer: () => true,
    store: {
      read: async () => ({
        applicationId: 'fixture-app',
        region: 'us',
        revision: 'v1',
        accounts,
      }),
    },
    client: {},
    sync: {
      resync: async (_s, account) => {
        calls.push(account.id);
        return { enabled: true, state: 'running', syncedCount: 10, totalCount: null, lastCompletedAt: null, requested: calls.length === 1 };
      },
    },
  };
  handler = createNylasLocalHandler(options);
  const headers = { 'Sec-Fetch-Site': 'same-origin', Origin: origin };
  const base = origin + '/api/integrations/nylas/mail/';
  const {
    accounts: [account],
  } = await fetch(base + 'accounts', { headers }).then((res) => res.json());
  const path = base + 'resync?account=' + account.id;
  assert.equal((await fetch(path, { headers })).status, 405);
  assert.equal(
    (await fetch(path, { method: 'POST', headers: { ...headers, Origin: 'http://other.test' } }))
      .status,
    403,
  );
  assert.equal(
    (await fetch(path, { method: 'POST', headers: { ...headers, 'Sec-Fetch-Site': 'cross-site' } }))
      .status,
    403,
  );
  assert.equal(
    (await fetch(base + 'resync?account=' + '0'.repeat(64), { method: 'POST', headers })).status,
    409,
  );
  const response = await fetch(path, { method: 'POST', headers });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).requested, true);
  assert.deepEqual(calls, ['private-grant']);
  handler = createNylasLocalHandler({ ...options, sync: null });
  const {
    accounts: [withoutSync],
  } = await fetch(base + 'accounts', { headers }).then((res) => res.json());
  const disabled = await fetch(base + 'resync?account=' + withoutSync.id, {
    method: 'POST',
    headers,
  });
  assert.equal(disabled.status, 409);
  assert.equal((await disabled.json()).error, 'mail_sync_unavailable');
});

test('requested repair finishes without advancing the incremental cursor or full-import timestamp', async () => {
  const account = { id: 'grant', provider: 'google' };
  let cp = {
    mode: 'repair',
    phase: 'listing',
    folderIndex: 0,
    runStartedAt: '2026-12-14T00:00:00Z',
    manualRequestedAt: '2026-12-14T00:00:00Z',
    lastRunAt: '2026-12-13T23:00:00Z',
    lastFullAt: '2026-12-13T00:00:00Z',
  };
  const sync = createNylasMailSync({
    now: () => Date.parse('2026-12-14T00:01:00Z'),
    store: {},
    client: { archiveMessageIds: async () => ({ data: [] }) },
    archive: {
      claim: async () => structuredClone(cp),
      commit: async (_s, _a, _lease, next) => {
        cp = next;
      },
      existing: async () => new Set(),
      status: async () => cp,
    },
  });
  for (let i = 0; i < 3; i++) await sync.runPage({}, account);
  assert.equal(cp.state, 'complete');
  assert.equal(cp.lastManualCompletedAt, '2026-12-14T00:01:00.000Z');
  assert.equal(cp.lastRunAt, '2026-12-13T23:00:00Z');
  assert.equal(cp.lastFullAt, '2026-12-13T00:00:00Z');
  assert.equal(cp.manualRequestedAt, undefined);
});
