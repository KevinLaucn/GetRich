import assert from 'node:assert/strict';
import test from 'node:test';
import {
  integrationCategories,
  integrationCategoryFromLocation,
  listIntegrationCatalog,
} from '../../app/frontend/src/config/integrations/index.ts';
import {
  createIntegrationStatusStore, integrationStatuses, mapFrankfurterStatus, summarizeIntegration,
  readFrankfurterConfig, updateFrankfurterConfig,
} from '../../app/frontend/src/services/integrations/connection-state.ts';
import { mapZernioStatus } from '../../app/frontend/src/services/integrations/zernio.ts';
import { resetPersistentCacheScopeForTests, setActiveCacheScope } from '../../app/frontend/src/lib/query-client.ts';

function persistentStoreFixture(t) {
  const storage = globalThis.localStorage;
  const disk = new Map();
  globalThis.localStorage = {
    getItem: (key) => disk.get(key) ?? null,
    setItem: (key, value) => disk.set(key, value),
    removeItem: (key) => disk.delete(key),
  };
  t.after(() => {
    globalThis.localStorage = storage;
    resetPersistentCacheScopeForTests();
  });
  setActiveCacheScope({ accountEmail: 'admin@example.test' });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  const create = () => createIntegrationStatusStore({
    lifecycle: {
      read: async () => { calls.push('lifecycle'); return { integrations: [] }; },
      map: () => 'healthy',
    },
    frankfurter: {
      read: async () => { calls.push('frankfurter'); return { enabled: true }; },
      map: mapFrankfurterStatus,
    },
  }, () => now, 'integrationStatuses');
  return { create, calls, advance: (ms) => { now += ms; } };
}

test('reloading during parallel probes retries unfinished reads and keeps completed ones', async (t) => {
  const { create, calls } = persistentStoreFixture(t);
  const first = create();
  await first.refresh('frankfurter');
  const pending = first.refresh('lifecycle');
  const reopened = create();
  const restored = reopened.getSnapshot();
  await pending;
  assert.equal(restored.lifecycle, undefined);
  assert.equal(restored.frankfurter.status, 'unverified');
  assert.deepEqual((await reopened.refresh('lifecycle')).data, { integrations: [] });
  await reopened.refresh('frankfurter');
  assert.deepEqual(calls, ['frankfurter', 'lifecycle', 'lifecycle']);
});

test('saving one provider does not renew the age of another on reload', async (t) => {
  const { create, calls, advance } = persistentStoreFixture(t);
  const first = create();
  await first.refresh('lifecycle');
  advance(6 * 60_000);
  await first.refresh('frankfurter');
  const reopened = create();
  await reopened.refresh('lifecycle');
  await reopened.refresh('frankfurter');
  assert.deepEqual(calls, ['lifecycle', 'frankfurter', 'lifecycle']);
});

test('an active provider cannot keep an expired sibling on disk usable', async (t) => {
  const { create, advance } = persistentStoreFixture(t);
  const first = create();
  await first.refresh('lifecycle');
  advance(31 * 60_000);
  await first.refresh('frankfurter');
  const restored = create().getSnapshot();
  assert.equal(restored.lifecycle, undefined);
  assert.equal(restored.frankfurter.data.enabled, true);
});

test('integration directory contains each service once, including Nylas', () => {
  const all = listIntegrationCatalog();
  assert.equal(all.length, 15);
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
  assert.deepEqual(
    listIntegrationCatalog('commerce').map(({ id }) => id),
    ['etsy', 'amazon-sp-api', 'amazon-ads', 'medusa'],
  );
  assert.deepEqual(
    listIntegrationCatalog('shipping').map(({ id }) => id),
    ['fedex', 'ups', 'yuntu'],
  );
  assert.equal(integrationCategoryFromLocation('connections', '?category=invalid'), 'all');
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
  assert.equal(mapFrankfurterStatus({ enabled: false, lastStatus: 'healthy' }), 'disabled');
  assert.equal(mapFrankfurterStatus(null), 'not_connected');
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
