import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import { createLocalAccountHandler } from '../../app/backend/legacy-node/src/modules/account/local-account.mjs';
import { createFrankfurterService, verifyFrankfurterRates } from '../../app/backend/legacy-node/src/modules/integrations/frankfurter.mjs';
import {
  integrationCategories,
  integrationCategoryFromLocation,
  listIntegrationCatalog,
} from '../../app/frontend/src/config/integrations/index.ts';
import {
  createIntegrationStatusStore, integrationStatuses, mapFrankfurterStatus, summarizeIntegration,
  readFrankfurterConfig, testFrankfurterConnection, updateFrankfurterConfig,
} from '../../app/frontend/src/services/integrations/connection-state.ts';
import { mapZernioStatus } from '../../app/frontend/src/services/integrations/zernio.ts';

test('integration directory contains each service once, including Nylas', () => {
  const all = listIntegrationCatalog();
  assert.equal(all.length, 13);
  assert.equal(all.find(({ id }) => id === 'nylas')?.category, 'social');
  assert.equal(new Set(all.map(({ id }) => id)).size, all.length);
  assert.ok(all.every((app) => !Object.hasOwn(app, 'setup') && !Object.hasOwn(app, 'connectionStatus')));
  const categorized = integrationCategories
    .slice(1)
    .flatMap(({ id }) => listIntegrationCatalog(id));
  assert.deepEqual(categorized.map(({ id }) => id).sort(), all.map(({ id }) => id).sort());
});

test('the directory retains category filtering', () => {
  assert.equal(integrationCategoryFromLocation('connections', '?category=mail'), 'all');
  assert.equal(integrationCategoryFromLocation('shipping', ''), 'shipping');
  assert.equal(integrationCategoryFromLocation('connections', '?category=commerce'), 'commerce');
  assert.equal(integrationCategoryFromLocation('connections', '?category=social'), 'social');
  assert.equal(integrationCategoryFromLocation('connections', '?category=ai'), 'ai');
  assert.equal(integrationCategoryFromLocation('connections', '?category=tools'), 'tools');
  assert.deepEqual(
    listIntegrationCatalog('social').map(({ id }) => id),
    ['site-analytics', 'nylas', 'zernio', 'wechat-bot'],
  );
  assert.deepEqual(
    listIntegrationCatalog('ai').map(({ id }) => id),
    ['openai-codex', 'custom-ai-api'],
  );
  assert.deepEqual(
    listIntegrationCatalog('tools').map(({ id }) => id),
    ['google-translate', 'frankfurter'],
  );
  assert.equal(integrationCategoryFromLocation('connections', '?category=invalid'), 'all');
});

test('Frankfurter verifies all selected non-base pairs and treats empty or partial data as unavailable', async () => {
  const base = 'CNY';
  const quotes = ['CNY', 'USD', 'EUR', 'XAU', 'BTC'];
  const usd = { base, quote: 'USD', rate: 0.138, date: '2026-12-14' };
  const partial = await verifyFrankfurterRates({
    base, quotes, readRates: async (input) => {
      assert.deepEqual(input.quotes, ['USD', 'EUR', 'XAU', 'BTC']);
      return [usd, { ...usd, quote: 'BTC', rate: null }, { ...usd, quote: 'EUR', base: 'USD' }];
    },
  });
  assert.equal(partial.state, 'error');
  assert.match(partial.message, /EUR、XAU、BTC/);
  assert.deepEqual(partial.sampleRates, [{ quote: 'USD', rate: usd.rate }]);
  const complete = await verifyFrankfurterRates({
    base, quotes, readRates: async ({ quotes }) => quotes.map((quote, i) =>
      ({ ...usd, quote, date: i === 3 ? '2026-12-12' : usd.date })),
  });
  assert.equal(complete.state, 'healthy');
  assert.equal(complete.sampleDate, '2026-12-12');
  assert.equal((await verifyFrankfurterRates({ base, quotes, readRates: async () => [] })).state, 'error');
  assert.equal((await verifyFrankfurterRates({ base, quotes: [base], readRates: async () => assert.fail() })).state, 'error');
});

test('connection snapshots coalesce consumers and clear stale requests at sign-out', async () => {
  let count = 0;
  let finish;
  let now = 1;
  const store = createIntegrationStatusStore({
    zernio: { read: () => {
      count++;
      return new Promise((resolve) => { finish = resolve; });
    }, map: mapZernioStatus },
  }, () => now);
  const a = store.refresh('zernio');
  const b = store.refresh('zernio', { force: true });
  assert.equal(a, b);
  await Promise.resolve();
  assert.equal(count, 1);
  const data = { state: 'verified', connectedCount: 2, reconnectCount: 0 };
  finish(data);
  assert.equal((await b).status, 'healthy');
  assert.equal((await store.refresh('zernio')).data, data);
  now += 60 * 60 * 1000;
  const stale = store.refresh('zernio');
  await Promise.resolve();
  store.reset();
  finish(data);
  assert.equal(await stale, undefined);
  assert.deepEqual(store.getSnapshot(), {});
  assert.equal(summarizeIntegration({ id: 'zernio' }, { status: 'unverified', data: { state: 'admin_required' } }).connected, false);
  assert.equal(summarizeIntegration({ id: 'zernio' }, { status: 'healthy', data }).connected, true);
  assert.equal(mapZernioStatus({ state: 'verified', connectedCount: 0, reconnectCount: 0 }), 'healthy');
  assert.equal(summarizeIntegration({ id: 'zernio' }, { status: 'healthy', data: { state: 'verified', connectedCount: 0, reconnectCount: 0 } }).connected, true);
  assert.equal(mapFrankfurterStatus({ enabled: false, lastStatus: 'healthy' }), 'not_connected');
});

test('opening Frankfurter settings prefers a concurrent save, but never reads across sessions', async () => {
  const originalFetch = globalThis.fetch;
  const original = {
    enabled: false, baseCurrency: 'CNY', enabledAssets: ['USD'],
    syncFrequency: 'hourly', lastStatus: 'unverified', lastCheckedAt: null,
  };
  const saved = { ...original, baseCurrency: 'USD', enabledAssets: ['EUR'] };
  let finish;
  globalThis.fetch = (request) => {
    if (request.method === 'PATCH') return Promise.resolve(Response.json(saved));
    return new Promise((resolve) => { finish = () => resolve(Response.json(original)); });
  };
  try {
    integrationStatuses.reset();
    const opening = readFrankfurterConfig();
    await Promise.resolve();
    assert.deepEqual(await updateFrankfurterConfig({ baseCurrency: 'USD' }), saved);
    finish();
    assert.deepEqual(await opening, saved);

    integrationStatuses.reset();
    const oldSessionRead = readFrankfurterConfig();
    await Promise.resolve();
    integrationStatuses.reset();
    await updateFrankfurterConfig({ baseCurrency: 'USD' });
    finish();
    await assert.rejects(oldSessionRead, /会话已变更/);
    assert.deepEqual(integrationStatuses.getSnapshot().frankfurter.data, saved);
  } finally {
    globalThis.fetch = originalFetch;
    integrationStatuses.reset();
  }
});

test('Frankfurter can retry failed reads and reopening settings bypasses the successful cache', async () => {
  const originalFetch = globalThis.fetch;
  const initial = {
    enabled: true, baseCurrency: 'CNY', enabledAssets: ['USD'],
    syncFrequency: 'hourly', lastStatus: 'unverified', lastCheckedAt: null,
  };
  let latest = initial;
  let reads = 0;
  globalThis.fetch = () => {
    if (++reads === 1) return Promise.resolve(Response.json({ error: 'unavailable' }, { status: 503 }));
    return Promise.resolve(Response.json(latest));
  };
  try {
    integrationStatuses.reset();
    assert.ok((await integrationStatuses.refresh('frankfurter')).error);
    assert.deepEqual((await integrationStatuses.refresh('frankfurter')).data, initial);
    latest = { ...initial, enabled: false };
    assert.deepEqual(await readFrankfurterConfig(), latest);
    assert.equal(reads, 3);
  } finally {
    globalThis.fetch = originalFetch;
    integrationStatuses.reset();
  }
});

test('Frankfurter writes in one tab are ordered and a rejected write does not block the next', async () => {
  const originalFetch = globalThis.fetch;
  const saved = {
    enabled: false, baseCurrency: 'USD', enabledAssets: ['EUR'],
    syncFrequency: 'hourly', lastStatus: 'unverified', lastCheckedAt: null,
  };
  const sent = [];
  let finish;
  globalThis.fetch = async (request) => {
    sent.push(await request.json());
    if (sent.length === 1) return new Promise((resolve) => { finish = resolve; });
    return Promise.resolve(Response.json(saved));
  };
  try {
    integrationStatuses.reset();
    const first = updateFrankfurterConfig({ baseCurrency: 'USD' });
    const second = updateFrankfurterConfig({ enabled: false });
    await new Promise(setImmediate);
    assert.deepEqual(sent, [{ baseCurrency: 'USD' }]);
    finish(Response.json({ error: 'conflict' }, { status: 409 }));
    await assert.rejects(first, /conflict/);
    assert.deepEqual(await second, saved);
    assert.deepEqual(sent, [{ baseCurrency: 'USD' }, { enabled: false }]);
  } finally {
    globalThis.fetch = originalFetch;
    integrationStatuses.reset();
  }
});

test('Frankfurter frontend adapter reaches HTTP handler; test is read-only and saving validates exact settings', async () => {
  const email = 'ops@example.com';
  const password = 'test-password-123';
  const salt = '0123456789abcdef0123456789abcdef';
  const verifier =
    salt +
    ':' +
    scryptSync(JSON.stringify([email, password]), salt, 32, {
      N: 32768,
      r: 8,
      p: 1,
      maxmem: 64 * 1024 * 1024,
    }).toString('hex');
  const probed = [];
  let delayProbe;
  const frankfurter = createFrankfurterService({
    healthCheckImpl: async ({ base, quotes }) => {
      probed.push({ base, quotes });
      if (delayProbe && base === 'GBP') await delayProbe();
      return {
        state: base === 'EUR' ? 'error' : 'healthy',
        checkedAt: '2026-12-14T00:00:00.000Z',
        sampleDate: '2026-12-14',
        sampleRates: quotes.slice(0, 1).map((quote) => ({ quote, rate: 0.14 })),
        message: '测试夹具',
      };
    },
  });

  const appServer = http.createServer();

  await new Promise((resolve) => appServer.listen(0, '127.0.0.1', resolve));
  const { port } = appServer.address();
  const origin = `http://127.0.0.1:${port}`;
  const authedHandler = createLocalAccountHandler({
    origins: [origin],
    verifier,
    store: { read: async () => ({}), update: async () => ({}) },
    frankfurter,
  });
  appServer.removeAllListeners('request');
  appServer.on('request', (req, res) => {
    const url = new URL(req.url, origin);
    if (url.pathname.startsWith('/api/account')) return authedHandler(req, res, url.pathname);
    res.writeHead(404).end();
  });

  const fetchReal = globalThis.fetch;
  try {
    const unauth = await fetch(`${origin}/api/account/integrations/frankfurter`, {
      headers: { Origin: origin },
    });
    assert.equal(unauth.status, 401);

    const login = await fetch(`${origin}/api/account/login`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.getSetCookie()[0].split(';')[0];

    const badPatch = await fetch(`${origin}/api/account/integrations/frankfurter`, {
      method: 'PATCH',
      headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ syncFrequency: 'every-second' }),
    });
    assert.equal(badPatch.status, 400);

    globalThis.fetch = async (request) => {
      const url = new URL(request.url);
      const headers = new Headers(request.headers);
      headers.set('Origin', origin);
      headers.set('Cookie', cookie);
      return fetchReal(new URL(url.pathname + url.search, origin), {
        method: request.method,
        headers,
        body: request.body ? await request.text() : undefined,
      });
    };
    integrationStatuses.reset();
    const probe = await testFrankfurterConnection({ baseCurrency: 'USD', enabledAssets: ['CNY'] });
    assert.equal(probe.state, 'healthy');
    const prior = await readFrankfurterConfig();
    assert.equal(prior.lastStatus, 'unverified');
    assert.equal(prior.enabled, false);
    const updated = await updateFrankfurterConfig({
      enabled: true,
      baseCurrency: 'USD',
      enabledAssets: ['CNY', 'XAU', 'BTC'],
    });
    assert.deepEqual(probed.at(-1), { base: 'USD', quotes: ['CNY', 'XAU', 'BTC'] });
    assert.equal(updated.lastStatus, 'healthy');
    assert.equal((await readFrankfurterConfig()).baseCurrency, 'USD');
    const changed = await updateFrankfurterConfig({ baseCurrency: 'EUR' });
    assert.equal(changed.lastStatus, 'error');
    assert.equal((await readFrankfurterConfig()).baseCurrency, 'EUR');
    const disabled = await updateFrankfurterConfig({ enabled: false });
    assert.equal(disabled.lastStatus, 'unverified');
    assert.equal(disabled.lastCheckedAt, null);
    assert.equal(probed.length, 3);

    await updateFrankfurterConfig({ enabled: true });
    let entered;
    let release;
    const started = new Promise((resolve) => { entered = resolve; });
    const held = new Promise((resolve) => { release = resolve; });
    delayProbe = () => { entered(); return held; };
    const save = updateFrankfurterConfig({ baseCurrency: 'GBP' });
    let disableWhileSaving;
    try {
      await started;
      // A separate tab does not share the initiating tab's in-memory write ordering.
      const fromAnotherTab = await fetchReal(`${origin}/api/account/integrations/frankfurter`, {
        method: 'PATCH', headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(fromAnotherTab.status, 200);
      disableWhileSaving = await fromAnotherTab.json();
    } finally {
      delayProbe = null;
      release();
    }
    const result = await save;
    assert.equal(disableWhileSaving.enabled, false);
    assert.equal(result.enabled, false, 'a pending settings save must preserve a concurrent disable');
    assert.equal(result.baseCurrency, 'GBP');
    assert.equal(result.lastStatus, 'unverified');
    assert.deepEqual(await readFrankfurterConfig(), result);
  } finally {
    globalThis.fetch = fetchReal;
    integrationStatuses.reset();
    await new Promise((resolve) => appServer.close(resolve));
  }
});
