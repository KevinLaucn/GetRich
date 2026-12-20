import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isDesktopRuntime, registerDesktopCacheScope, withDesktopCache,
} from '../../app/frontend/src/lib/platform/index.ts';
import { mergeHeadPageIntoInfiniteData } from '../../app/frontend/src/lib/list/cache.ts';

test('withDesktopCache passes through in web mode without desktop runtime', async () => {
  assert.equal(isDesktopRuntime(), false);
  const value = await withDesktopCache({
    namespace: 'mail',
    cacheKey: 'k1',
    fetcher: async () => ({ ok: true }),
  });
  assert.deepEqual(value, { ok: true });
});

test('withDesktopCache persists on success, falls back on network error, and rethrows 401', async () => {
  const store = new Map();
  const prev = globalThis.__TAURI_INTERNALS__;
  globalThis.__TAURI_INTERNALS__ = {
    invoke: async (cmd, args) => {
      if (cmd === 'desktop_cache_put') {
        store.set(String(args.cacheKey), String(args.payloadJson));
        return null;
      }
      if (cmd === 'desktop_cache_get') {
        return store.get(String(args.cacheKey)) ?? null;
      }
      return null;
    },
  };
  try {
    assert.equal(isDesktopRuntime(), true);
    const live = await withDesktopCache({
      namespace: 'mail-inbox',
      cacheKey: 'mail:inbox:acc1',
      fetcher: async () => ({ threads: ['t1'] }),
    });
    assert.deepEqual(live, { threads: ['t1'] });

    const offline = await withDesktopCache({
      namespace: 'mail-inbox',
      cacheKey: 'mail:inbox:acc1',
      fetcher: async () => {
        throw new Error('network down');
      },
    });
    assert.deepEqual(offline, { threads: ['t1'] });

    await assert.rejects(
      withDesktopCache({
        namespace: 'mail-inbox',
        cacheKey: 'mail:inbox:acc1',
        fetcher: async () => {
          throw Object.assign(new Error('Unauthorized'), { status: 401 });
        },
      }),
      /Unauthorized/,
    );
  } finally {
    globalThis.__TAURI_INTERNALS__ = prev;
  }
});

test('cancelled desktop reads never persist or return a delayed cached result', async () => {
  const prev = globalThis.__TAURI_INTERNALS__;
  const writes = [];
  const late = new AbortController();
  globalThis.__TAURI_INTERNALS__ = {
    invoke: async (cmd, args) => {
      if (cmd === 'desktop_cache_put') writes.push(args);
      if (cmd === 'desktop_cache_get') {
        late.abort();
        return '{"cached":true}';
      }
      return null;
    },
  };
  const options = { namespace: 'mail', cacheKey: 'synthetic' };
  try {
    const online = new AbortController();
    await assert.rejects(withDesktopCache({
      ...options,
      signal: online.signal,
      fetcher: async () => {
        online.abort();
        return { fresh: true };
      },
    }), { name: 'AbortError' });
    assert.deepEqual(writes, []);

    await assert.rejects(withDesktopCache({
      ...options,
      signal: late.signal,
      fetcher: async () => { throw new Error('offline'); },
    }), { name: 'AbortError' });
  } finally {
    globalThis.__TAURI_INTERNALS__ = prev;
  }
});

test('desktop cache uses SQLite offline and the authoritative server when online', async () => {
  const prevTauri = globalThis.__TAURI_INTERNALS__;
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let networkCalls = 0;

  globalThis.__TAURI_INTERNALS__ = {
    invoke: async (cmd) => {
      if (cmd === 'desktop_cache_get') return null;
      return null;
    },
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { onLine: false },
  });

  try {
    const offlineData = await withDesktopCache({
      namespace: 'mail-inbox',
      cacheKey: 'offline:test',
      localReader: async () => ({ threads: [{ id: 't1' }], source: 'sqlite' }),
      fetcher: async () => {
        networkCalls += 1;
        return { threads: [{ id: 't2' }] };
      },
    });
    assert.equal(networkCalls, 0);
    assert.deepEqual(offlineData, { threads: [{ id: 't1' }], source: 'sqlite' });

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { onLine: true },
    });
    const liveResult = await withDesktopCache({
      namespace: 'mail-inbox',
      cacheKey: 'localfirst:test',
      localReader: async () => ({ threads: [{ id: 't1' }], source: 'sqlite' }),
      fetcher: async () => {
        networkCalls += 1;
        return { threads: [{ id: 't2' }], source: 'archive' };
      },
    });
    assert.equal(networkCalls, 1);
    assert.deepEqual(liveResult, { threads: [{ id: 't2' }], source: 'archive' });
  } finally {
    globalThis.__TAURI_INTERNALS__ = prevTauri;
    if (prevNavigator) Object.defineProperty(globalThis, 'navigator', prevNavigator);
  }
});

test('authoritative deletion is remembered even while the native sync copy is stale', async () => {
  const prev = globalThis.__TAURI_INTERNALS__;
  const store = new Map();
  globalThis.__TAURI_INTERNALS__ = {
    invoke: async (cmd, args) => {
      if (cmd === 'desktop_cache_put') store.set(args.cacheKey, args.payloadJson);
      if (cmd === 'desktop_cache_get') return store.get(args.cacheKey) ?? null;
      return null;
    },
  };
  const options = {
    namespace: 'mail-thread',
    cacheKey: 'mail:thread:fixture',
    localReader: async () => ({ messages: [{ id: 'old' }] }),
  };
  try {
    await assert.rejects(withDesktopCache({
      ...options,
      fetcher: async () => { throw Object.assign(new Error('gone'), { status: 404 }); },
    }), { status: 404 });
    await assert.rejects(withDesktopCache({
      ...options,
      fetcher: async () => { throw new Error('offline'); },
    }), /offline/);
    assert.deepEqual(await withDesktopCache({
      ...options,
      fetcher: async () => ({ messages: [{ id: 'new' }] }),
    }), { messages: [{ id: 'new' }] });
    assert.deepEqual(await withDesktopCache({
      ...options,
      fetcher: async () => { throw new Error('offline'); },
    }), { messages: [{ id: 'new' }] });
  } finally {
    globalThis.__TAURI_INTERNALS__ = prev;
  }
});

test('offline favors a newer native projection over an older exact snapshot', async () => {
  const prev = globalThis.__TAURI_INTERNALS__;
  const nativeUpdatedAt = '2026-12-21T08:00:01.000Z';
  globalThis.__TAURI_INTERNALS__ = {
    invoke: async (cmd) => cmd === 'desktop_cache_get'
      ? JSON.stringify({ desktopCacheAt: Date.parse('2026-12-21T08:00:00.000Z'), data: { messages: [] } })
      : null,
  };
  try {
    const local = { nativeUpdatedAt, messages: [{ id: 'cached-by-delta' }] };
    assert.deepEqual(await withDesktopCache({
      namespace: 'mail-thread',
      cacheKey: 'mail:thread:fixture-newer',
      localReader: async () => local,
      fetcher: async () => { throw new Error('offline'); },
    }), local);
  } finally {
    globalThis.__TAURI_INTERNALS__ = prev;
  }
});

test('a completed HTTP read from the previous session is discarded', async () => {
  const prev = globalThis.__TAURI_INTERNALS__;
  const writes = [];
  let scope = 'session-a';
  registerDesktopCacheScope(() => scope);
  globalThis.__TAURI_INTERNALS__ = {
    invoke: async (cmd) => { if (cmd === 'desktop_cache_put') writes.push(cmd); return null; },
  };
  try {
    await assert.rejects(withDesktopCache({
      namespace: 'mail-thread',
      cacheKey: 'mail:thread:scope',
      fetcher: async () => {
        scope = 'session-b';
        return { messages: [{ id: 'a' }] };
      },
    }), { name: 'AbortError' });
    assert.deepEqual(writes, []);
  } finally {
    registerDesktopCacheScope(null);
    globalThis.__TAURI_INTERNALS__ = prev;
  }
});

test('mergeHeadPageIntoInfiniteData deduplicates tail when cursor unchanged and truncates when cursor shifts', () => {
  const getItems = (p) => p.items;
  const setItems = (p, items) => ({ ...p, items });
  const getKey = (i) => i.id;
  const getNext = (p) => p.nextCursor;

  const existing = {
    pages: [
      { items: [{ id: 'a' }, { id: 'b' }], nextCursor: 'c1' },
      { items: [{ id: 'c' }, { id: 'd' }], nextCursor: 'c2' },
    ],
    pageParams: [null, 'c1'],
  };

  // Same nextCursor: keep tail and deduplicate overlapping item 'c'
  const mergedSame = mergeHeadPageIntoInfiniteData(
    existing,
    { items: [{ id: 'new' }, { id: 'a' }, { id: 'c' }], nextCursor: 'c1' },
    getItems,
    setItems,
    getKey,
    getNext,
  );
  assert.equal(mergedSame.pages.length, 2);
  assert.deepEqual(mergedSame.pages[0].items.map((x) => x.id), ['new', 'a', 'c']);
  assert.deepEqual(mergedSame.pages[1].items.map((x) => x.id), ['d']);

  // Changed nextCursor: truncate stale tail so next scroll loads from new cursor 'c1-new'
  const mergedShifted = mergeHeadPageIntoInfiniteData(
    existing,
    { items: [{ id: 'new1' }, { id: 'new2' }], nextCursor: 'c1-new' },
    getItems,
    setItems,
    getKey,
    getNext,
  );
  assert.equal(mergedShifted.pages.length, 1);
  assert.equal(mergedShifted.pages[0].nextCursor, 'c1-new');
});
