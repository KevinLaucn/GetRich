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
} from '../../app/backend/legacy-node/src/integrations/nylas/server-configured-bindings.mjs';
import { createNylasLocalHandler } from '../../app/backend/legacy-node/src/modules/integrations/nylas-local.mjs';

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
  let savedBinding;
  handler = createNylasLocalHandler({
    managed: true,
    origin,
    store: {
      bindAccount: async (account, revision) => {
        savedBinding = { account, revision };
      },
      read: async () => ({
        name: 'Nylas',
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
      authorizationUrl: (_config, _callback, state, provider) =>
        'https://api.us.nylas.com/v3/connect/auth?' + new URLSearchParams({ state, provider }),
      exchange: async () => 'grant-fixture',
      grant: async (_config, id) => ({ id, email: 'account@example.test', provider: 'imap' }),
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
    const auth = await fetch(path + '/authorize', {
      ...opts,
      body: JSON.stringify({ returnTo: 'mail', provider: 'imap' }),
    });
    assert.equal(auth.status, 200);
    const url = new URL((await auth.json()).url);
    assert.equal(url.searchParams.get('provider'), 'imap');
    const cookie = auth.headers.get('set-cookie').split(';')[0];
    const response = await fetch(
      path + '/callback?code=fixture-code&state=' + url.searchParams.get('state'),
      {
        headers: { Cookie: cookie },
        redirect: 'manual',
      },
    );
    assert.equal(response.headers.get('location'), '/app/settings/mail?nylas=connected');
    assert.deepEqual(savedBinding, {
      account: { id: 'grant-fixture', email: 'account@example.test', provider: 'imap' },
      revision: 'fixture-revision',
    });
    assert.equal(check, 1);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('mailbox health is scoped and reconnect cannot silently replace the bound grant', async (t) => {
  let handler;
  const server = createServer((req, res) => void handler(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = 'http://localhost:' + server.address().port;
  const base = origin + '/api/integrations/nylas';
  const mailbox = { id: 'existing-grant', email: 'account@example.test', provider: 'google' };
  let returned = 'different-grant';
  const saved = [],
    checked = [];
  handler = createNylasLocalHandler({
    managed: true,
    origin,
    store: {
      read: async () => ({
        applicationId: 'app',
        region: 'us',
        revision: 'rev',
        accounts: [mailbox],
      }),
      bindAccount: async (account) => saved.push(account.id),
    },
    client: {
      grantHealth: async (_config, id) => {
        checked.push(id);
        return 'reauthorize';
      },
      callbackRegistered: async () => true,
      authorizationUrl: (_config, _callback, state, provider, hint) =>
        'https://api.us.nylas.com/v3/connect/auth?' +
        new URLSearchParams({ state, provider, login_hint: hint }),
      exchange: async () => returned,
      grant: async (_config, id) => ({ ...mailbox, id }),
    },
  });
  const headers = { 'Sec-Fetch-Site': 'same-origin' };
  const list = await fetch(base + '/mail/accounts', { headers }).then((res) => res.json());
  const check = base + '/mail/connection-check?account=';
  assert.equal((await fetch(check + list.accounts[0].id)).status, 403);
  assert.equal((await fetch(check + '0'.repeat(64), { headers })).status, 409);
  const health = await fetch(check + list.accounts[0].id, { headers }).then((res) => res.json());
  assert.equal(health.state, 'reauthorize');
  assert.doesNotMatch(JSON.stringify(health), /existing-grant|account@example/);
  assert.deepEqual(checked, ['existing-grant']);
  const authorize = (email) =>
    fetch(base + '/authorize', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ returnTo: 'mail', provider: 'google', reauthorizeEmail: email }),
    });
  assert.notEqual((await authorize('other@example.test')).status, 200);
  async function callback() {
    const auth = await authorize(mailbox.email);
    assert.equal(auth.status, 200);
    const url = new URL((await auth.json()).url);
    assert.equal(url.searchParams.get('login_hint'), mailbox.email);
    const cookie = auth.headers.get('set-cookie').split(';')[0];
    const reply = await fetch(
      base + '/callback?code=fixture&state=' + url.searchParams.get('state'),
      { headers: { Cookie: cookie }, redirect: 'manual' },
    );
    return reply.headers.get('location');
  }
  assert.equal(await callback(), '/app/settings/mail?nylas=failed');
  assert.deepEqual(saved, []);
  returned = mailbox.id;
  assert.equal(await callback(), '/app/settings/mail?nylas=connected');
  assert.deepEqual(saved, [mailbox.id]);
});

test('grant details expose the actual scope list, not the provider configuration; connection test only reads one ID', async () => {
  const { createNylasClient } = await import('../../app/backend/legacy-node/src/integrations/nylas/client.mjs');
  const settings = { region: 'us', apiKey: 'fixture-only' };
  const seen = [];
  const client = createNylasClient(async (address, options) => {
    const url = new URL(address);
    seen.push(url.pathname);
    assert.equal(options.method, 'GET');
    if (url.pathname.endsWith('/messages')) {
      assert.deepEqual(Object.fromEntries(url.searchParams), { limit: '1', select: 'id' });
      return Response.json({ data: [] });
    }
    return Response.json({
      data: {
        id: 'grant-example',
        grant_status: 'valid',
        scope: [
          'https://www.googleapis.com/auth/gmail.readonly',
          'offline_access',
          'offline_access',
        ],
        created_at: 1735689600,
        settings: { password: 'not-projected' },
        credential_id: 'not-projected',
      },
    });
  });
  assert.deepEqual(await client.grantDetails(settings, 'grant-example'), {
    state: 'connected',
    scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'offline_access'],
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: null,
  });
  await client.probeMailboxRead(settings, 'grant-example');
  assert.deepEqual(seen, ['/v3/grants/grant-example', '/v3/grants/grant-example/messages']);
});

test('grant aliases requests expose_aliases=true, normalizes emails, and excludes primary address', async () => {
  const { createNylasClient } = await import('../../app/backend/legacy-node/src/integrations/nylas/client.mjs');
  const settings = { region: 'us', apiKey: 'fixture-only' };
  const requested = [];
  const client = createNylasClient(async (address, options) => {
    const url = new URL(address);
    requested.push(url.pathname + url.search);
    assert.equal(options.method, 'GET');
    return Response.json({
      data: {
        id: 'grant-example',
        email: 'primary@example.com',
        email_aliases: [
          'Primary@example.com',
          ' Sales@example.com ',
          'sales@example.com',
          'invalid-address',
          'support@example.com',
        ],
      },
    });
  });
  assert.deepEqual(await client.grantAliases(settings, 'grant-example'), {
    aliases: ['sales@example.com', 'support@example.com'],
  });
  assert.deepEqual(requested, ['/v3/grants/grant-example?expose_aliases=true']);
});
