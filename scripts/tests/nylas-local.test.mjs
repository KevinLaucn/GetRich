import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createNylasClient } from '../../app/backend/legacy-node/src/integrations/nylas/client.mjs';
import { createLocalNylasStore } from '../../app/backend/legacy-node/src/integrations/nylas/json-binding-store.mjs';
import { createNylasLocalHandler } from '../../app/backend/legacy-node/src/modules/integrations/nylas-local.mjs';

test('loopback Nylas preflight, explicit save, OAuth grant, replay protection and secret isolation', async () => {
  const box = await mkdtemp(join(tmpdir(), 'fcj-ny-test-'));
  const folder = join(box, 'private-settings');
  const store = createLocalNylasStore(folder);
  const base = '/api/integrations/nylas';
  let count = 0;
  let now = 10;
  let callbackRegistered = false;
  let callback;
  let responseFailure = false;
  const calls = [];
  const client = createNylasClient(async (input, options) => {
    const url = new URL(input);
    calls.push([url.origin, url.pathname, options.method]);
    const header = options.headers.Authorization;
    assert.equal(options.redirect, 'error');
    if (header === 'Bearer rejected-credential')
      return Response.json({ detail: 'SECRET DEBUG DATA' }, { status: 403 });
    if (url.pathname === '/v3/applications')
      return Response.json({
        data: {
          application_id: header === 'Bearer other-credential' ? 'app-other' : 'app-test',
          region: 'us',
          environment: 'sandbox',
        },
      });
    if (url.pathname === '/v3/applications/redirect-uris')
      return Response.json({ data: callbackRegistered ? [{ url: callback }] : [] });
    if (url.pathname === '/v3/connect/token') {
      count++;
      assert.deepEqual(JSON.parse(options.body), {
        client_id: 'app-test',
        client_secret: 'test-credential',
        redirect_uri: callback,
        grant_type: 'authorization_code',
        code: 'fixture-code',
      });
      return Response.json({
        grant_id: 'fixture-grant-private',
        access_token: 'never-return-token',
      });
    }
    assert.equal(url.pathname, '/v3/grants/fixture-grant-private');
    return Response.json({ data: { email: 'tester@example.test', provider: 'google' } });
  });
  let handler;
  const server = createServer((req, res) => void handler(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const origin = 'http://localhost:' + port;
  callback = origin + base + '/callback';
  handler = createNylasLocalHandler({
    origin,
    store: {
      read: () => store.read(),
      write: async (value) => {
        if (responseFailure) throw new Error('disk unavailable');
        await store.write(value);
      },
    },
    client,
    now: () => now,
  });
  const call = (path, data, extra = {}) =>
    new Promise((resolve, reject) => {
      const body = data && JSON.stringify(data);
      const req = request(
        {
          host: '127.0.0.1',
          port,
          path: base + path,
          method: body ? 'POST' : 'GET',
          headers: {
            Host: 'localhost:' + port,
            ...(body
              ? {
                  Origin: origin,
                  'Content-Type': 'application/json',
                  'Content-Length': Buffer.byteLength(body),
                }
              : {}),
            ...extra,
          },
        },
        (response) => {
          let text = '';
          response.setEncoding('utf8');
          response.on('data', (chunk) => {
            text += chunk;
          });
          response.on('end', () =>
            resolve({
              status: response.statusCode,
              headers: response.headers,
              text,
              data: text ? JSON.parse(text) : null,
            }),
          );
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  const candidate = { region: 'us', apiKey: 'test-credential', name: 'Fixture' };
  async function probe(values = candidate) {
    return call('/test', values);
  }
  try {
    assert.equal((await call('/status')).data.configured, null);
    assert.equal((await call('/status', null, { Host: 'evil.test' })).status, 403);
    assert.equal((await probe({ ...candidate, region: 'invalid' })).status, 400);
    assert.equal((await call('/test', candidate, { Origin: 'https://other.test' })).status, 403);
    const rejected = await probe({ ...candidate, apiKey: 'rejected-credential' });
    assert.equal(rejected.data.error, 'provider_auth');
    assert.ok(!rejected.text.includes('SECRET DEBUG DATA'));

    const ok = await probe();
    assert.equal(ok.data.result.callback, 'missing');
    assert.equal(await store.read(), null);
    assert.equal((await call('/save', { testId: 'fake' })).data.error, 'stale_test');
    assert.equal((await call('/save', { testId: ok.data.testId })).status, 200);
    assert.equal((await call('/save', { testId: ok.data.testId })).data.error, 'stale_test');
    const saved = await call('/status');
    assert.ok(!saved.text.includes('test-credential'));
    assert.equal((await stat(join(folder, 'nylas.json'))).mode & 0o777, 0o600);
    assert.equal((await stat(folder)).mode & 0o777, 0o700);

    const bad = await probe({ ...candidate, apiKey: 'other-credential' });
    assert.equal(
      (await call('/save', { testId: bad.data.testId })).data.error,
      'application_mismatch',
    );
    const replace = await probe({ ...candidate, name: 'Changed' });
    responseFailure = true;
    assert.equal(
      (await call('/save', { testId: replace.data.testId })).data.error,
      'storage_error',
    );
    responseFailure = false;
    assert.equal((await call('/status')).data.configured.name, 'Fixture');

    assert.equal((await call('/authorize', {})).data.error, 'callback_unavailable');
    callbackRegistered = true;
    const auth = await call('/authorize', {});
    assert.equal(auth.status, 200);
    const url = new URL(auth.data.url);
    const state = url.searchParams.get('state');
    assert.equal(url.origin, 'https://api.us.nylas.com');
    assert.equal(url.searchParams.get('redirect_uri'), callback);
    const cb = '/callback?code=fixture-code&state=' + state;
    const cookie = auth.headers['set-cookie'][0].split(';')[0];
    assert.match(auth.headers['set-cookie'][0], /HttpOnly; SameSite=Lax/);
    assert.match((await call(cb)).headers.location, /nylas=expired/);
    assert.match((await call(cb, null, { Cookie: cookie })).headers.location, /nylas=connected/);
    assert.match((await call(cb, null, { Cookie: cookie })).headers.location, /nylas=expired/);
    assert.equal(count, 1);
    const final = await call('/status');
    assert.equal(final.data.configured.callback, 'registered');
    assert.deepEqual(final.data.configured.accounts, [
      { email: 'tester@example.test', provider: 'google' },
    ]);
    for (const part of ['fixture-grant-private', 'never-return-token', 'test-credential'])
      assert.ok(!final.text.includes(part));
    assert.ok(!String(await readFile(join(folder, 'nylas.json'))).includes('never-return-token'));
    assert.equal((await call('/authorize', { returnTo: 'https://example.test/' })).status, 400);
    const mailAuth = await call('/authorize', { returnTo: 'mail', provider: 'imap' });
    assert.equal(mailAuth.status, 200);
    const mailUrl = new URL(mailAuth.data.url);
    assert.equal(mailUrl.searchParams.get('provider'), 'imap');
    assert.equal(mailUrl.searchParams.get('options'), 'smtp_required');
    const mailState = mailUrl.searchParams.get('state');
    const mailCookie = mailAuth.headers['set-cookie'][0].split(';')[0];
    const mailCallback = await call('/callback?code=fixture-code&state=' + mailState, null, {
      Cookie: mailCookie,
    });
    assert.equal(mailCallback.headers.location, '/app/settings/mail?nylas=connected');
    assert.equal((await store.read()).accounts.length, 1);
    const expiring = await probe();
    now += 301000;
    assert.equal((await call('/save', { testId: expiring.data.testId })).data.error, 'stale_test');
    assert.ok(calls.every(([origin]) => origin === 'https://api.us.nylas.com'));
    await chmod(join(folder, 'nylas.json'), 0o644);
    assert.equal((await call('/status')).data.error, 'storage_error');
    await writeFile(join(box, 'no-leak'), 'done', { mode: 0o600 });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(box, { recursive: true, force: true });
  }
});
