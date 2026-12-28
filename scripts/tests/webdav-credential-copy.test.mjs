import assert from 'node:assert/strict';
import test from 'node:test';
import { copyWebDavPassword } from '../../app/frontend/src/services/webdav-password.ts';

function fixture() {
  const credential = Object.freeze({ id: 'test', generation: 7, status: 'active', passwordAvailable: true });
  const controller = new AbortController();
  const writes = [];
  const options = {
    credential,
    signal: controller.signal,
    currentCredential: () => credential,
    requestPassword: async (signal) => {
      assert.equal(signal, controller.signal);
      return 'fixture-login';
    },
    revealPassword: async (id, generation, password, signal) => {
      assert.deepEqual([id, generation, password], ['test', 7, 'fixture-login']);
      assert.equal(signal, controller.signal);
      return { value: 'fixture-dav' };
    },
    copy: async (value) => { writes.push(value); },
  };
  return { options, controller, writes };
}

test('WebDAV reauthenticates every copy at the original generation, without returning a secret', async t => {
  const { options, writes } = fixture();
  const prompt = t.mock.method(options, 'requestPassword');
  const reveal = t.mock.method(options, 'revealPassword');
  assert.equal(await copyWebDavPassword(options), undefined);
  assert.equal(await copyWebDavPassword(options), undefined);
  assert.equal(prompt.mock.callCount(), 2);
  assert.equal(reveal.mock.callCount(), 2);
  assert.deepEqual(writes, ['fixture-dav', 'fixture-dav']);
});

test('WebDAV skips legacy and revoked credentials, cancellations and rejected authentication', async () => {
  for (const change of [{ passwordAvailable: false }, { status: 'revoked' }]) {
    const { options, writes } = fixture();
    options.currentCredential = () => ({ ...options.credential, ...change });
    options.requestPassword = () => assert.fail('unexpected password verification');
    await copyWebDavPassword(options);
    assert.deepEqual(writes, []);
  }
  const { options, writes } = fixture();
  options.revealPassword = async () => { throw new Error('verification rejected'); };
  await assert.rejects(copyWebDavPassword(options), /verification rejected/);
  options.requestPassword = async () => null;
  await copyWebDavPassword(options);
  assert.deepEqual(writes, []);
});

test('WebDAV drops a stale prompt or late reveal across cancellation, scope, generation or status changes', async () => {
  for (const boundary of ['requestPassword', 'revealPassword']) {
    for (const change of ['abort', 'scope', 'generation', 'revoked']) {
      const { options, controller, writes } = fixture();
      const original = options[boundary];
      let current = options.credential;
      options.currentCredential = () => current;
      options[boundary] = async (...args) => {
        const result = await original(...args);
        if (change === 'abort') controller.abort();
        if (change === 'scope') current = undefined;
        if (change === 'generation') current = { ...options.credential, generation: 8 };
        if (change === 'revoked') current = { ...options.credential, status: 'revoked' };
        return result;
      };
      if (boundary === 'requestPassword') {
        options.revealPassword = () => assert.fail('stale verification must not request a password');
      }
      await copyWebDavPassword(options);
      assert.deepEqual(writes, []);
    }
  }
});
