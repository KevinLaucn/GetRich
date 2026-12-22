import assert from 'node:assert/strict';
import test from 'node:test';
import { setActiveDesktopServer } from '../../app/frontend/src/lib/platform/index.ts';
import { readNylasMessage, readNylasThread } from '../../app/frontend/src/services/integrations/nylas.ts';

test('native email thread uses its own cursor and can read saved bodies while the provider is disabled', async () => {
  const previousTauri = globalThis.__TAURI_INTERNALS__;
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const calls = [];
  const localCursor = 'sqlite-thread:100:11111111-1111-4111-8111-111111111111';
  const cachedBody = { id: 'f'.repeat(64), body: 'Synthetic content.', bodyMissing: false };
  globalThis.__TAURI_INTERNALS__ = {
    invoke: async (command, args) => {
      calls.push({ command, args });
      if (command === 'desktop_cache_get' && args.cacheKey.endsWith(':server-cursor')) {
        return JSON.stringify({ messages: [{ id: 'exact-server-page' }], nextCursor: null });
      }
      if (command === 'desktop_mail_thread_local') {
        return {
          messages: [{ id: args.cursor ? 'local-page-two' : 'local-page-one', bodyMissing: true }],
          nextCursor: args.cursor ? null : localCursor,
        };
      }
      if (command === 'desktop_mail_message_local') return { message: cachedBody };
      if (command === 'desktop_http_request') {
        return {
          status: 409,
          body: JSON.stringify({ error: 'integration_disabled' }),
          headers: { 'content-type': 'application/json' },
        };
      }
      return null;
    },
  };
  const navigatorState = { onLine: false };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: navigatorState });
  const localStorageMap = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key) => localStorageMap.get(key) ?? null,
    setItem: (key, value) => localStorageMap.set(key, value),
    removeItem: (key) => localStorageMap.delete(key),
  } });
  const account = 'a'.repeat(64);
  const thread = '22222222-2222-4222-8222-222222222222';
  try {
    assert.equal((await readNylasThread(account, thread)).nextCursor, localCursor);
    assert.equal((await readNylasThread(account, thread, localCursor)).messages[0].id, 'local-page-two');
    assert.equal((await readNylasThread(account, thread, 'server-cursor')).messages[0].id, 'exact-server-page');
    assert.deepEqual((await readNylasMessage(account, thread, cachedBody.id)).message, cachedBody);
    assert.equal(calls.filter(({ command }) => command === 'desktop_mail_thread_local').length, 2);
    assert.equal(calls.some(({ command }) => command === 'desktop_http_request'), false);

    navigatorState.onLine = true;
    setActiveDesktopServer('https://mail-fixture.invalid');
    assert.deepEqual((await readNylasMessage(account, thread, cachedBody.id)).message, cachedBody);
    assert.equal(calls.filter(({ command }) => command === 'desktop_http_request').length, 1);
  } finally {
    setActiveDesktopServer(null);
    globalThis.__TAURI_INTERNALS__ = previousTauri;
    if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator);
    else delete globalThis.navigator;
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
    else delete globalThis.localStorage;
  }
});
