import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { IconCache } from '../../app/frontend/src/features/vault/vault-icon-cache.ts';
import { VaultIconStore } from '../../app/frontend/src/features/vault/vault-icon-store.ts';
import { iconScope, sealIcons, openIcons, MAX_ICONS, MAX_FAILURES, MAX_ENCODED } from '../../app/frontend/src/features/vault/worker/icon-snapshot.ts';

const base = 'https://fixture.example.test/vault';
const host = 'login.example.test';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nmf8AAAAASUVORK5CYII=';

test('peer opt-out invalidates an already queued database read as well as decryption', async () => {
  const broadcast = globalThis.BroadcastChannel;
  const storage = globalThis.indexedDB;
  const key = 'a'.repeat(64);
  let peer, read, finish;
  const db = {
    close() {},
    transaction: () => ({ objectStore: () => ({ get() {
      read = { result: { nonce: 'old', sealed: 'fixture' } };
      return read;
    } }) }),
  };
  globalThis.indexedDB = { open() {
    const request = { result: db };
    queueMicrotask(() => request.onsuccess());
    return request;
  } };
  globalThis.BroadcastChannel = class { constructor() { peer = this; } close() {} };
  const client = { rpc: async kind => {
    if (kind === 'iconScope') return key;
    assert.equal(kind, 'iconOpen');
    return new Promise(resolve => { finish = resolve; });
  } };
  try {
    for (const decrypting of [false, true]) {
      const store = await VaultIconStore.connect(client, 'fixture', () => {});
      const restore = store.restore();
      if (decrypting) { read.onsuccess(); await Promise.resolve(); }
      peer.onmessage({ data: key });
      if (decrypting) finish([]);
      else read.onsuccess();
      assert.equal(await restore, null);
      store.close();
    }
  } finally {
    globalThis.BroadcastChannel = broadcast;
    if (storage === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = storage;
  }
});

test('a failure storm neither consumes success slots nor prevents later hosts or retries', () => {
  const cache = new IconCache(base, []);
  cache.update(host, png, 1);
  for (let i = 0; i < 400; i++) {
    const next = 'site' + i + '.example.test';
    assert.equal(cache.read(next, 2).due, true);
    cache.update(next, null, 2);
  }
  assert.equal(cache.rows().length, MAX_FAILURES + 1);
  assert.equal(cache.read(host, 3).png, png);
  const restored = new IconCache(base, cache.rows(), 3);
  assert.equal(restored.read('site399.example.test', 3).due, false);
  assert.equal(restored.read('site399.example.test', 300003).due, true);
  const stale = 8 * 86400000;
  assert.equal(restored.read(host, stale).due, true);
  restored.update(host, null, stale);
  assert.deepEqual(restored.read(host, stale + 1), { png, due: false });
  assert.deepEqual(restored.read(host, stale + 300001), { png, due: true });
});

test('merging full peer snapshots keeps recent successes, retry state and capacity', () => {
  const initial = Array.from({ length: MAX_ICONS }, (_, i) => [`site${i}.example.test`, 1, png, 0]);
  const one = new IconCache(base, initial, 2);
  const two = new IconCache(base, initial, 2);
  one.update(host, png, 3);
  two.update(host, null, 4);
  for (let i = 0; i < 8; i++) two.update(`fresh${i}.example.test`, png, 4);
  two.merge(one.rows(), 5);
  assert.equal(two.rows().length, MAX_ICONS);
  assert.deepEqual(two.read(host, 5), { png, due: false });
  for (let i = 0; i < 8; i++) assert.equal(two.read(`fresh${i}.example.test`, 5).png, png);
  const stale = 8 * 86400000;
  two.update(host, null, stale);
  two.merge(one.rows(), stale);
  assert.deepEqual(two.read(host, stale), { png, due: false });
  one.update(host, png, stale + 1);
  two.merge(one.rows(), stale + 1);
  assert.equal(two.rows().find(row => row[0] === host)[3], 0);
});

test('icon LRU caps both successes and total encoded bytes', () => {
  const cache = new IconCache(base, []);
  for (let i = 0; i < MAX_ICONS; i++) cache.update(i + '.example.test', png);
  cache.read('0.example.test');
  cache.update(host, png);
  assert.equal(cache.read('1.example.test').png, undefined);
  assert.equal(cache.read('0.example.test').png, png);
  assert.equal(cache.rows().length, MAX_ICONS);
  for (let i = 0; i < 60; i++) cache.update(i + '.example.test', png.padEnd(65536, 'a'));
  assert.ok(cache.rows().reduce((sum, row) => sum + row[2].length, 0) <= MAX_ENCODED);
  cache.clear();
  assert.deepEqual(cache.rows(), []);
});

test('pinned Bitwarden SDK opens a scoped icon snapshot only after a fresh unlock', async () => {
  const sdk = createRequire(import.meta.url)('@bitwarden/sdk-internal');
  const user = crypto.randomUUID();
  const email = 'synthetic@example.test';
  const owner = 'https://app.example.test::owner@example.test';
  const key = sdk.PureCrypto.make_user_key_aes256_cbc_hmac();
  // Use only ephemeral test material. The SDK's legacy initialization API
  // exercises local data encryption without registering an upstream account.
  const privateKey = sdk.PureCrypto.symmetric_encrypt_bytes(sdk.PureCrypto.rsa_generate_keypair(), key);
  async function unlocked() {
    const client = new sdk.PasswordManagerClient({ get_access_token: async () => null }, undefined, new sdk.ManagedSettingsClient());
    const entries = new Map();
    const empty = { get: async id => entries.get(id) ?? null, list: async () => [...entries.values()], set: async (id, value) => { entries.set(id, value); } };
    client.platform().state().register_client_managed_repositories({
      cipher: empty, folder: empty, local_user_data_key_state: empty, organization_shared_key: empty,
      send: empty, policy: empty, organization: empty,
    });
    client.km_state_bridge().register_bridge_impl(new Proxy({}, { get: () => async () => null }));
    await client.unlock().unlock({ legacy: {
      userId: user, kdfParams: { pBKDF2: { iterations: 600000 } }, email,
      accountCryptographicState: { V1: { private_key: privateKey } },
      method: { decryptedKey: { decrypted_user_key: Buffer.from(key).toString('base64') } },
    } });
    return client;
  }
  const first = await unlocked();
  const scope = await iconScope(owner, base, user, email);
  const rows = [[host, 123, png, 0]];
  const sealed = sealIcons(first.crypto(), scope, rows);
  for (const value of [host, email, owner, user, base, png]) assert.equal((scope + sealed).includes(value), false);
  await first.unlock().lock();
  assert.throws(() => openIcons(first.crypto(), scope, sealed));
  first.free();
  const next = await unlocked();
  assert.deepEqual(openIcons(next.crypto(), scope, sealed), rows);
  for (const other of [
    await iconScope(owner + '2', base, user, email), await iconScope(owner, base + '2', user, email),
    await iconScope(owner, base, crypto.randomUUID(), email), await iconScope(owner, base, user, 'other@example.test'),
  ]) {
    assert.notEqual(other, scope);
    assert.throws(() => openIcons(next.crypto(), other, sealed));
  }
  assert.throws(() => openIcons(next.crypto(), scope, sealed.slice(0, -6)));
  assert.throws(() => sealIcons(next.crypto(), scope, [['https://name@example.test/path', 0, png, 0]]));
  assert.throws(() => sealIcons(next.crypto(), scope, [[host, 0, '<svg/>', 0]]));
  await next.unlock().lock();
  next.free();
});
