import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  registerAuthoritativeInvalidationHandler,
  withDesktopCache,
} from '../../app/frontend/src/lib/platform/cache.ts';
import { desktopPlatform } from '../../app/frontend/src/lib/platform/index.ts';

test('desktop cache clears kv_cache, local mail mirror, and in-memory state on 401/403 while keeping transient offline fallback', async () => {
  const prevTauri = globalThis.__TAURI_INTERNALS__;
  const calls = [];
  let invalidated = 0;

  globalThis.__TAURI_INTERNALS__ = {
    invoke: async () => null,
  };

  const origDelete = desktopPlatform.deleteLocalCache;
  const origClear = desktopPlatform.clearRebuildableCache;
  const origGet = desktopPlatform.getLocalCache;

  desktopPlatform.deleteLocalCache = async (key) => {
    calls.push(['deleteLocalCache', key]);
  };
  desktopPlatform.clearRebuildableCache = async () => {
    calls.push(['clearRebuildableCache']);
  };
  desktopPlatform.getLocalCache = async () => ({ cached: true });

  registerAuthoritativeInvalidationHandler(() => {
    invalidated += 1;
  });

  try {
    // 1. Transient network error keeps offline fallback and does NOT wipe cache
    const fallback = await withDesktopCache({
      namespace: 'mail-inbox',
      cacheKey: 'mail:inbox:acc1',
      fetcher: async () => {
        throw new TypeError('Failed to fetch');
      },
      localReader: async () => ({ threads: ['cached-thread'] }),
    });
    assert.deepEqual(fallback, { threads: ['cached-thread'] });
    assert.equal(calls.length, 0);
    assert.equal(invalidated, 0);

    // 2. 401 rejection wipes kv_cache, local SQLite mail mirror, and triggers in-memory invalidation
    await assert.rejects(
      () =>
        withDesktopCache({
          namespace: 'mail-inbox',
          cacheKey: 'mail:inbox:acc1',
          fetcher: async () => {
            throw Object.assign(new Error('Unauthorized'), { status: 401 });
          },
          localReader: async () => ({ threads: ['cached-thread'] }),
        }),
      (err) => err?.status === 401,
    );
    assert.deepEqual(calls, [
      ['deleteLocalCache', 'mail:inbox:acc1'],
      ['clearRebuildableCache'],
    ]);
    assert.equal(invalidated, 1);

    // 3. Background localFirst 403 rejection clears both cache layers and notifies in-memory state
    calls.length = 0;
    const localFirstResult = await withDesktopCache({
      namespace: 'mail-inbox',
      cacheKey: 'mail:inbox:acc2',
      localFirst: true,
      fetcher: async () => {
        throw Object.assign(new Error('Forbidden'), { status: 403 });
      },
      localReader: async () => ({ threads: ['stale'] }),
    });
    assert.deepEqual(localFirstResult, { threads: ['stale'] });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(calls, [
      ['deleteLocalCache', 'mail:inbox:acc2'],
      ['clearRebuildableCache'],
    ]);
    assert.equal(invalidated, 2);
  } finally {
    desktopPlatform.deleteLocalCache = origDelete;
    desktopPlatform.clearRebuildableCache = origClear;
    desktopPlatform.getLocalCache = origGet;
    registerAuthoritativeInvalidationHandler(null);
    if (prevTauri === undefined) {
      delete globalThis.__TAURI_INTERNALS__;
    } else {
      globalThis.__TAURI_INTERNALS__ = prevTauri;
    }
  }
});
