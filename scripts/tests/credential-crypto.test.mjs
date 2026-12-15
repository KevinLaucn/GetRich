import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { loadCredentialCrypto } from '../../app/backend/legacy-node/src/core/credential-crypto.mjs';

const validKey = () => randomBytes(32).toString('base64url');
const context = { purpose: 'integration-token', workspaceId: 'studio', recordId: 'credential-1' };
const env = (key = validKey()) => ({ FACAI_MASTER_KEY: key });

test('loads from the secret file and opens encrypted values across process contexts', async () => {
  const key = validKey();
  const box = await loadCredentialCrypto(
    { FACAI_MASTER_KEY_FILE: '/run/secrets/master' },
    async (path) => {
      assert.equal(path, '/run/secrets/master');
      return key + '\n';
    },
  );
  const input = 'test credential 测试';
  const first = box.encrypt(input, context);
  assert.notEqual(first, box.encrypt(input, context));
  assert.ok(!first.includes(input));
  assert.equal((await loadCredentialCrypto(env(key))).decrypt(first, context), input);
});

test('rejects wrong keys, changed ciphertext, and different records, workspaces or purposes', async () => {
  const box = await loadCredentialCrypto(env());
  const other = await loadCredentialCrypto(env());
  const encrypted = box.encrypt('test credential', context);
  const parts = encrypted.split('.');
  const bytes = Buffer.from(parts[4], 'base64url');
  bytes[0] ^= 1;
  parts[4] = bytes.toString('base64url');
  assert.throws(() => box.decrypt(parts.join('.'), context), /decryption failed/);
  assert.throws(() => other.decrypt(encrypted, context), /decryption failed/);
  for (const field of ['recordId', 'workspaceId', 'purpose'])
    assert.throws(
      () => box.decrypt(encrypted, { ...context, [field]: 'different' }),
      /decryption failed/,
    );
});

test('requires exactly one properly encoded 32-byte key and never falls back', async () => {
  await assert.rejects(loadCredentialCrypto({}), /exactly one/);
  await assert.rejects(
    loadCredentialCrypto({ ...env(), FACAI_MASTER_KEY_FILE: '/x' }),
    /exactly one/,
  );
  await assert.rejects(loadCredentialCrypto(env('1'.repeat(32))), /expected 32 bytes/);
  await assert.rejects(
    loadCredentialCrypto({ FACAI_MASTER_KEY_FILE: '/x' }, async () => {
      throw new Error('path secret');
    }),
    /expected 32 bytes/,
  );
});
