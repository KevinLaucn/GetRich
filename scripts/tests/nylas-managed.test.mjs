import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createManagedNylasStore,
  loadManagedNylas,
} from '../../backend/src/integrations/nylas/managed-store.mjs';
import { createNylasLocalHandler } from '../../backend/src/modules/integrations/nylas-local.mjs';

test('managed credentials are backend-only, grants persist separately and keys can rotate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'facai-managed-'));
  const credentials = await loadManagedNylas(
    { NYLAS_CLIENT_ID: 'app-fixture', NYLAS_REGION: 'us', NYLAS_API_KEY_FILE: '/fixture' },
    async () => 'test-key\n',
  );
  try {
    const store = createManagedNylasStore(dir, credentials);
    const initial = await store.read();
    assert.deepEqual(initial.accounts, []);
    await store.write({
      ...initial,
      accounts: [
        {
          id: 'grant-fixture',
          email: 'account@example.test',
          provider: 'google',
          accessToken: 'not-persisted',
        },
      ],
    });
    const raw = await readFile(join(dir, 'grants.json'), 'utf8');
    assert.doesNotMatch(raw, /apiKey|test-key|accessToken|not-persisted/);
    const reopened = await createManagedNylasStore(dir, {
      ...credentials,
      apiKey: 'new-test-key',
    }).read();
    assert.equal(reopened.apiKey, 'new-test-key');
    assert.equal(reopened.accounts.length, 1);
    assert.notEqual(reopened.revision, initial.revision);
    await assert.rejects(
      createManagedNylasStore(dir, { ...credentials, applicationId: 'other-app' }).read(),
    );
    await assert.rejects(
      loadManagedNylas({
        NYLAS_CLIENT_ID: 'app-fixture',
        NYLAS_REGION: 'us',
        NYLAS_API_KEY: 'test-key',
        NYLAS_API_KEY_FILE: '/fixture',
      }),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('managed setup blocks browser credential endpoints but allows authorize', async () => {
  let handler;
  const server = createServer((req, res) => void handler(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://localhost:' + server.address().port;
  let check = 0;
  handler = createNylasLocalHandler({
    managed: true,
    origin,
    store: {
      read: async () => ({
        apiKey: 'test-key',
        applicationId: 'fixture-id',
        region: 'us',
        callback: 'registered',
        accounts: [],
        revision: 'fixture-revision',
      }),
    },
    client: {
      callbackRegistered: async () => {
        check++;
        return true;
      },
      authorizationUrl: () => 'https://api.us.nylas.com/v3/connect/auth',
    },
  });
  const path = origin + '/api/integrations/nylas';
  try {
    const r = await fetch(path + '/status');
    assert.equal(r.status, 200);
    const status = await r.json();
    assert.equal(status.managed, true);
    assert.doesNotMatch(JSON.stringify(status), /test-key|fixture-revision/);
    const opts = {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: '{}',
    };
    assert.equal((await fetch(path + '/test', opts)).status, 405);
    assert.equal((await fetch(path + '/save', opts)).status, 405);
    assert.equal((await fetch(path + '/authorize', opts)).status, 200);
    assert.equal(check, 1);
  } finally {
    server.close();
    await once(server, 'close');
  }
});
