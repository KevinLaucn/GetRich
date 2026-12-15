import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { test } from 'node:test';
import { verifyDemoAccount } from '../../app/frontend/src/services/auth/demo-session.ts';

test('demo account verifies the normalized email and exact password', async () => {
  const salt = 'a'.repeat(32);
  const email = 'demo@example.test';
  const password = 'Fixture-only 123+';
  const digest = scryptSync(JSON.stringify([email, password]), salt, 32, {
    N: 32768,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024,
  }).toString('hex');
  const verifier = salt + ':' + digest;
  assert.deepEqual(await verifyDemoAccount(' DEMO@example.test ', password, verifier), { email });
  assert.equal(await verifyDemoAccount(email, 'wrong password', verifier), null);
  assert.equal(await verifyDemoAccount('other@example.test', password, verifier), null);
  await assert.rejects(() => verifyDemoAccount(email, password, ''), /not configured/);
});
