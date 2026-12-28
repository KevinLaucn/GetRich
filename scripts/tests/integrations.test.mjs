import assert from 'node:assert/strict';
import test from 'node:test';
import {
  integrationCategories,
  integrationCategoryFromLocation,
  listIntegrationCatalog,
} from '../../app/frontend/src/config/integrations/index.ts';
import {
  createIntegrationStatusStore, integrationStatuses, mapFrankfurterStatus, summarizeIntegration,
  readFrankfurterConfig, setIntegrationEnabled, updateFrankfurterConfig,
} from '../../app/frontend/src/services/integrations/connection-state.ts';
import { mapZernioStatus } from '../../app/frontend/src/services/integrations/zernio.ts';
import { beginWechatBinding, cancelWechatBinding, fetchWechatBot, manageWechatAccount, pollWechatBinding } from '../../app/frontend/src/services/integrations/wechat-bot.ts';
import { appQueryClient, getMemoryCacheScope, toolsSettingsKey, invalidateToolsSettings, resetPersistentCacheScopeForTests, setActiveCacheScope } from '../../app/frontend/src/lib/query-client.ts';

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

test('invalidation rejects a pre-save lifecycle response even if the reader ignores abort', async (t) => {
  persistentStoreFixture(t);
  const reads = [];
  const store = createIntegrationStatusStore({
    lifecycle: {
      read: (signal) => new Promise((resolve) => reads.push({ signal, resolve })),
      map: () => 'healthy',
    },
  }, Date.now, 'integrationStatuses');
  store.set('lifecycle', { integrations: ['old'] });
  const beforeSave = store.refresh('lifecycle', { force: true });
  await Promise.resolve();
  store.invalidate('lifecycle');
  assert.equal(store.getSnapshot().lifecycle.pending, false);
  assert.equal(reads[0].signal.aborted, true);
  const afterSave = store.refresh('lifecycle');
  await Promise.resolve();
  assert.equal(reads.length, 2);
  reads[1].resolve({ integrations: ['new'] });
  await afterSave;
  reads[0].resolve({ integrations: ['stale'] });
  assert.equal(await beforeSave, undefined);
  assert.deepEqual(store.getSnapshot().lifecycle.data, { integrations: ['new'] });
});

test('a late lifecycle response cannot publish after account or data mode changes', async (t) => {
  persistentStoreFixture(t);
  const reads = [];
  const store = createIntegrationStatusStore({
    lifecycle: {
      read: (signal) => new Promise((resolve) => reads.push({ signal, resolve })),
      map: () => 'healthy',
    },
  }, Date.now, 'integrationStatuses');
  const accountA = store.getGeneration();
  const first = store.refresh('lifecycle');
  await Promise.resolve();
  setActiveCacheScope({ accountEmail: 'other@example.test' });
  // No subscriber needs to read the new scope before the prior request settles.
  reads[0].resolve({ integrations: ['account-a'] });
  assert.equal(await first, undefined);
  assert.equal(store.set('lifecycle', { integrations: ['account-a'] }, accountA), undefined);
  assert.deepEqual(store.getSnapshot(), {});

  const second = store.refresh('lifecycle');
  await Promise.resolve();
  setActiveCacheScope({ accountEmail: 'other@example.test', dataSource: 'demo' });
  reads[1].resolve({ integrations: ['live'] });
  assert.equal(await second, undefined);
  assert.deepEqual(store.getSnapshot(), {});
});

test('a rejected service toggle does not roll back a different successful service', async (t) => {
  persistentStoreFixture(t);
  integrationStatuses.reset();
  t.after(() => integrationStatuses.reset());
  const capabilities = {
    canAuthorize: false, canConfigure: true, canHealthCheck: true,
    canSync: false, canToggle: true, canWebhook: false,
  };
  const summary = (providerId, enabled = true) => ({
    providerId, enabled, configured: true, capabilities,
    health: enabled ? 'healthy' : 'disabled', runtimeState: enabled ? 'active' : 'paused',
  });
  const google = summary('google-translate');
  const medusa = summary('medusa');
  const updatedMedusa = summary('medusa', false);
  integrationStatuses.set('lifecycle', { integrations: [google, medusa] });
  let rejectGoogle;
  t.mock.method(globalThis, 'fetch', (request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith('/google-translate/enabled'))
      return new Promise((resolve) => { rejectGoogle = resolve; });
    if (path.endsWith('/medusa/enabled'))
      return Promise.resolve(Response.json({ integration: updatedMedusa }));
    if (path.endsWith('/lifecycle'))
      return Promise.resolve(Response.json({ integrations: [google, updatedMedusa] }));
    throw new Error('Unexpected integration request');
  });
  const failed = assert.rejects(setIntegrationEnabled('google-translate', false), { code: 'provider_unavailable' });
  await setIntegrationEnabled('medusa', false);
  rejectGoogle(Response.json({ error: 'provider_unavailable' }, { status: 503 }));
  await failed;
  assert.deepEqual(integrationStatuses.getSnapshot().lifecycle.data.integrations, [google, updatedMedusa]);
});

test('shipping integration toggle invalidates current tools settings without touching other account scope', async (t) => {
  persistentStoreFixture(t);
  integrationStatuses.reset();
  t.after(() => { integrationStatuses.reset(); appQueryClient.clear(); });
  const activeKey = toolsSettingsKey(getMemoryCacheScope());
  const unrelatedKey = toolsSettingsKey('unrelated-server-and-owner');
  appQueryClient.setQueryData(activeKey, {effectiveEnabled:true});
  appQueryClient.setQueryData(unrelatedKey, {effectiveEnabled:true});
  const summary = {
    providerId: 'fedex', enabled: true, configured: true, health: 'healthy', runtimeState: 'active',
    capabilities: {canAuthorize:false, canConfigure:true, canHealthCheck:true, canSync:false, canToggle:true, canWebhook:false},
  };
  integrationStatuses.set('lifecycle', {integrations:[summary]});
  const disabled = {...summary, enabled:false, health:'disabled', runtimeState:'paused'};
  t.mock.method(globalThis,'fetch',request => {
    const path = new URL(request.url).pathname;
    if (path.endsWith('/fedex/enabled')) return Promise.resolve(Response.json({integration:disabled}));
    if (path.endsWith('/lifecycle')) return Promise.resolve(Response.json({integrations:[disabled]}));
    throw new Error('Unexpected integration request');
  });
  await setIntegrationEnabled('fedex',false);
  assert.equal(appQueryClient.getQueryState(activeKey)?.isInvalidated,true);
  assert.equal(appQueryClient.getQueryState(unrelatedKey)?.isInvalidated,false);
});

test('tools invalidation fences even an initial settings read with no cached result', async (t) => {
  persistentStoreFixture(t);
  t.after(() => appQueryClient.clear());
  const key = toolsSettingsKey(getMemoryCacheScope());
  let release;
  const prior = appQueryClient.fetchQuery({queryKey:key, queryFn:()=>new Promise(resolve=>{release=resolve;})});
  const cancelled = assert.rejects(prior);
  await invalidateToolsSettings();
  release({effectiveEnabled:true});
  await cancelled;
  assert.equal(appQueryClient.getQueryData(key),undefined);
  const latest = await appQueryClient.fetchQuery({queryKey:key,queryFn:async()=>({effectiveEnabled:false})});
  assert.equal(latest.effectiveEnabled,false);
});
test('integration directory contains each service once, including Gmail', () => {
  const all = listIntegrationCatalog();
  assert.equal(all.length, 16);
  assert.equal(all.find(({ id }) => id === 'gmail')?.category, 'social');
  const vault = all.find(({ id }) => id === 'vaultwarden');
  assert.equal(vault.purpose, '兼容 Bitwarden 客户端协议的 Rust 服务端');
  assert.equal(vault.capabilities.canSync, false);
  assert.equal(vault.capabilities.canAuthorize, false);
  assert.equal(new Set(all.map(({ id }) => id)).size, all.length);
  assert.ok(all.every((app) => !Object.hasOwn(app, 'setup') && !Object.hasOwn(app, 'connectionStatus')));
  const categorized = integrationCategories
    .slice(1)
    .flatMap(({ id }) => listIntegrationCatalog(id));
  assert.deepEqual(categorized.map(({ id }) => id).sort(), all.map(({ id }) => id).sort());
});

test('WeChat uses only the account API and separates QR, PIN, approval and account revisions', async (t) => {
  persistentStoreFixture(t);
  const id = crypto.randomUUID();
  const revision = crypto.randomUUID();
  const connectionId = crypto.randomUUID();
  const signal = new AbortController().signal;
  const status = {
    enabled: true, accounts: [{ connectionId, displayName: '工作微信', ownerHint: '***1234', enabled: true, state: 'connected' }],
    revision, protocolVersion: '2.4.10', latestVersion: '2.5.0', updateAvailable: true,
  };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (request) => {
    const url = new URL(request.url);
    const body = request.method === 'GET' ? null : await request.json();
    requests.push([request.method, url.pathname + url.search, body]);
    if (url.pathname.endsWith('/cancel')) return Response.json({ ok: true });
    if (url.pathname.includes('/bind')) return Response.json({ id, state: 'waiting', qrDataUrl: null, ownerHint: null });
    return Response.json(status);
  });
  assert.deepEqual(await fetchWechatBot(signal), status);
  await beginWechatBinding({ displayName: '工作微信' });
  await pollWechatBinding(id, signal, '012345');
  await pollWechatBinding(id, signal, undefined, true);
  await cancelWechatBinding(id);
  await beginWechatBinding({ connectionId, revision });
  await manageWechatAccount(connectionId, revision, 'disable');
  const prefix = '/api/account/integrations/wechat-bot';
  assert.deepEqual(requests, [
    ['GET', prefix, null],
    ['POST', prefix + '/bind', { displayName: '工作微信' }],
    ['POST', prefix + '/bind/poll', { id, pin: '012345', confirm: false }],
    ['POST', prefix + '/bind/poll', { id, confirm: true }],
    ['POST', prefix + '/bind/cancel', { id }],
    ['POST', prefix + '/bind', { connectionId, revision }],
    ['POST', prefix + '/manage', { connectionId, revision, action: 'disable' }],
  ]);
  await assert.rejects(manageWechatAccount(connectionId, revision, 'delete'));
  await assert.rejects(beginWechatBinding({ connectionId }));
  await assert.rejects(beginWechatBinding({ connectionId, revision, displayName: '混合请求' }));
  assert.equal(requests.length, 7);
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
    ['site-analytics', 'gmail', 'zernio', 'wechat-bot'],
  );
  assert.deepEqual(
    listIntegrationCatalog('ai').map(({ id }) => id),
    ['openai-codex', 'custom-ai-api'],
  );
  assert.deepEqual(
    listIntegrationCatalog('tools').map(({ id }) => id),
    ['google-translate', 'vaultwarden', 'frankfurter'],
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

test('Gmail lifecycle overrides saved OAuth client configuration with actual authorization health', () => {
  const entry = { status: 'healthy', data: { configured: true, enabled: true, hasClientSecret: true } };
  const lifecycle = { configured: true, enabled: true, health: 'auth_expired', connectedAccounts: 1 };
  const expired = summarizeIntegration({ id: 'gmail' }, entry, lifecycle);
  assert.equal(expired.connectionStatus, 'auth_expired');
  assert.equal(expired.connected, false);
  assert.equal(expired.connectedAccounts, 1);
  assert.equal(summarizeIntegration({ id: 'gmail' }, entry, { ...lifecycle, health: 'healthy' }).connected, true);
  assert.equal(summarizeIntegration({ id: 'gmail' }, entry, { ...lifecycle, health: 'error' }).connectionStatus, 'error');
  assert.equal(summarizeIntegration({ id: 'gmail' }, entry, { ...lifecycle, enabled: false }).connectionStatus, 'disabled');
});
