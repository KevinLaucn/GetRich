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

  const origClear = desktopPlatform.clearRebuildableCache;
  const origGet = desktopPlatform.getLocalCache;

  desktopPlatform.clearRebuildableCache = async () => {
    calls.push(['clearRebuildableCache']);
  };
  desktopPlatform.getLocalCache = async () => null;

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
      ['clearRebuildableCache'],
    ]);
    assert.equal(invalidated, 1);

    // 3. An online 403 never returns local rows and clears/invalidates state.
    calls.length = 0;
    await assert.rejects(withDesktopCache({
      namespace: 'mail-inbox',
      cacheKey: 'mail:inbox:acc2',
      fetcher: async () => {
        throw Object.assign(new Error('Forbidden'), { status: 403 });
      },
      localReader: async () => ({ threads: ['stale'] }),
    }), { status: 403 });
    assert.deepEqual(calls, [
      ['clearRebuildableCache'],
    ]);
    assert.equal(invalidated, 2);
  } finally {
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
