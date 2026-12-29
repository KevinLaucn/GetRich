import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// Exercise the real native Worker message handler and account transport,
// substituting only the external SDK (no credentials or real network).
test('Vault account Worker validates internal requests and successful replies on browser and desktop', async (t) => {
  const origin = 'https://vault.example.test/vault';
  const email = 'fixture@example.test';
  const password = 'synthetic-master-secret';
  const challenge = 'synthetic-challenge';
  const pin = '123456';
  const config = { enabled: true, origin, revision: 'synthetic-revision', hasPin: true };
  const routes = [];
  const replies = [];
  let next = 0;
  let pending;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './sdk.js' && context.parentURL?.endsWith('/native-worker.js')) {
        const sdk = `
          export async function initSdk() {}
          export class VaultSession {
            async signIn() { return { items: [], folders: [], failures: 0 }; }
            async items() { return { items: [], folders: [{ id: 'new', name: 'After refresh' }], failures: 0 }; }
            destroy() {}
          }`;
        return nextResolve('data:text/javascript,' + encodeURIComponent(sdk), context);
      }
      return nextResolve(specifier, context);
    },
  });
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const originalSelf = globalThis.self;
  const originalFetch = globalThis.fetch;
  t.after(() => {
    hook.deregister();
    globalThis.fetch = originalFetch;
    if (originalSelf === undefined) delete globalThis.self; else globalThis.self = originalSelf;
    if (originalLocation) Object.defineProperty(globalThis, 'location', originalLocation); else delete globalThis.location;
  });
  Object.defineProperty(globalThis, 'location', { value: { origin: 'https://getrich.example.test' }, configurable: true });
  function consume(url, method, headers, body) {
    routes.push({ url, method, headers, body: JSON.parse(body) });
    const reply = replies.shift();
    assert.ok(reply, 'unexpected account network request');
    return { status: reply.status ?? 200, body: reply.raw ?? JSON.stringify(reply.body), headers: { 'content-type': reply.contentType ?? 'application/json' } };
  }
  globalThis.self = { postMessage(message) {
    if (message.desktopTransport === 'request') {
      const { url, method, headers, body } = message.request;
      const response = consume(url, method, headers, body);
      queueMicrotask(() => self.onmessage({ data: { desktopTransport: 'response', transportId: message.transportId, ok: true, response } }));
    } else pending?.resolve(message);
  } };
  globalThis.fetch = async (url, init) => {
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');
    const { status, body, headers } = consume(new URL(url).pathname, init.method, init.headers, init.body);
    return new Response(body, { status, headers });
  };
  await import('../../app/frontend/src/features/vault/worker/native-worker.js');
  const rpc = async (kind, ...args) => {
    const id = ++next;
    pending = Promise.withResolvers();
    self.onmessage({ data: { id, kind, args } });
    const result = await pending.promise;
    assert.equal(result.id, id);
    return result;
  };
  const verify = async () => assert.equal((await rpc('loginVerified', origin, email, password)).ok, true);
  const reject = result => {
    assert.equal(result.ok, false);
    assert.match(result.error, /^保险库/);
    assert.ok(!JSON.stringify(result).includes(password));
    assert.ok(!JSON.stringify(result).includes('synthetic-invalid-secret'));
  };
  try {
    for (const mode of ['browser', 'desktop']) {
      if (mode === 'desktop') self.onmessage({ data: { desktopTransport: 'enable' } });
      // The challenge is well-typed but an invalid credential field must be
      // rejected before its nonce is used in a second request.
      replies.push({ body: { challenge, masterPassword: 123 } });
      let start = routes.length;
      const malformedChallenge = await rpc('autoLogin', origin, '', pin, true);
      assert.equal(routes.length, start + 1, 'malformed challenge must not dispatch a credential request');
      reject(malformedChallenge);

      // Invalid outgoing configuration cannot reach either transport.
      await verify();
      start = routes.length;
      reject(await rpc('saveVerified', { origin, enabled: 'false', pin }));
      assert.equal(routes.length, start);

      await verify();
      replies.push({ body: { enabled: 'true', extra: 'synthetic-invalid-secret' } });
      reject(await rpc('saveVerified', { origin, enabled: true, pin }));

      await verify();
      replies.push({ body: { challenge } });
      start = routes.length;
      reject(await rpc('resetPin', { origin, revision: config.revision, pin: 123456 }));
      assert.equal(routes.length, start + 1, 'invalid PIN request must stop after the valid challenge');

      await verify();
      replies.push({ body: { challenge } }, { body: { enabled: true, revision: 123 } });
      reject(await rpc('resetPin', { origin, revision: config.revision, pin }));

      await verify();
      replies.push({ status: 201, body: config });
      reject(await rpc('saveVerified', { origin, enabled: true, pin }));
      await verify();
      replies.push({ body: config, contentType: 'text/html' });
      reject(await rpc('saveVerified', { origin, enabled: true, pin }));

      await verify();
      replies.push({ raw: '{synthetic-invalid-secret' });
      reject(await rpc('saveVerified', { origin, enabled: true, pin }));

      await verify();
      replies.push({ body: { ...config, unknownExtra: 'synthetic-invalid-secret' } });
      const validConfig = await rpc('saveVerified', { origin, enabled: true, pin });
      assert.equal(validConfig.ok, true);
      assert.deepEqual(validConfig.result, config);

      await verify();
      replies.push({ body: { challenge } }, { body: config });
      assert.deepEqual((await rpc('resetPin', { origin, revision: config.revision, pin })).result, config);

      replies.push({ body: { challenge } }, { body: { challenge: null, email, masterPassword: password } });
      const unlock = await rpc('autoLogin', origin, '', pin, true);
      assert.deepEqual(unlock.result, { items: [], folders: [], failures: 0 }, 'unlock reuses the initial sync');
      assert.ok(!JSON.stringify(unlock).includes(password));
      assert.deepEqual((await rpc('list')).result.folders, [{ id: 'new', name: 'After refresh' }]);

      replies.push({ status: 403, body: { message: 'synthetic-invalid-secret' } });
      const failed = await rpc('autoLogin', origin, '', pin, true);
      reject(failed);
      assert.equal(failed.status, 403);
      assert.equal(replies.length, 0);
    }
    for (const request of routes) {
      assert.equal(request.headers['x-getrich-vault-unlock'], '1');
      assert.match(request.url, /^\/api\/account\/integrations\/vaultwarden(?:\/(?:unlock|pin))?$/);
    }
  } finally {
    await rpc('logout');
  }
});

test('Vault desktop host bridge independently rejects invalid request bodies and off-scope routes', async (t) => {
  const origin = 'https://getrich.example.test';
  const vaultOrigin = origin + '/vault';
  const calls = [];
  const replies = [];
  const fixtures = {
    '@getrich/vault-sdk-worker?worker': `export default class VaultWorker {
      postMessage(message) { globalThis.__vaultFixtureHostMessages.push(message); }
      terminate() {}
    }`,
    '@/lib/platform': `export const desktopPlatform={httpRequest: async (...args)=>{
      globalThis.__vaultFixtureHostCalls.push(args); return {status:200,body:'{}',headers:{}};
    }, vaultHttpRequest:async()=>{throw Error('Unexpected external call')}};
    export const getActiveDesktopServer=()=>${JSON.stringify(origin)};
    export const isDesktopRuntime=()=>true;`,
    '@/lib/query-client': `export const getMemoryCacheScope=()=>'fixture';`,
    '@/services/integrations/vaultwarden-capability': `export const VAULTWARDEN_SESSION_CLEAR='fixture'; export class VaultwardenChangeEvent{}; export const publishVaultwardenChange=()=>{};`,
    '@/services/auth/account-session': `export const readAccountSession=async()=>({});`,
  };
  const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
    const substitute = fixtures[specifier];
    if (substitute !== undefined && context.parentURL?.endsWith('/vaultwarden-session.ts'))
      return nextResolve('data:text/javascript,' + encodeURIComponent(substitute), context);
    return nextResolve(specifier, context);
  }});
  const originalWindow = globalThis.window;
  globalThis.window = { addEventListener() {} };
  globalThis.__vaultFixtureHostCalls = calls;
  globalThis.__vaultFixtureHostMessages = replies;
  t.after(() => {
    hooks.deregister();
    if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow;
    delete globalThis.__vaultFixtureHostCalls;
    delete globalThis.__vaultFixtureHostMessages;
  });
  const { VaultClient } = await import('../../app/frontend/src/services/integrations/vaultwarden-session.ts');
  const client = new VaultClient();
  // Establish the normal origin/scope through the public RPC entry.
  const login = client.rpc('loginVerified', vaultOrigin, 'fixture@example.test', 'synthetic');
  await new Promise(resolve => setImmediate(resolve));
  const loginMessage = replies.at(-1);
  client.worker.onmessage({ data: { id: loginMessage.id, ok: true, result: true } });
  await login;
  async function request(method, url, body) {
    const transportId = replies.length + 1;
    client.worker.onmessage({ data: { desktopTransport:'request', transportId, kind:'account', request:{ url, method, body:JSON.stringify(body), headers:{} } } });
    await new Promise(resolve => setImmediate(resolve));
    return replies.at(-1);
  }
  const path = '/api/account/integrations/vaultwarden';
  try {
    assert.equal((await request('POST', path+'/unlock', { origin:vaultOrigin, pin:42 })).ok, false);
    assert.equal((await request('PUT', path, { origin:vaultOrigin, enabled:'true' })).ok, false);
    assert.equal((await request('POST', path+'/pin', { origin:vaultOrigin, pin:'123456' })).ok, false);
    assert.equal((await request('POST', path+'/unlock', { origin:'https://other.example.test/vault' })).ok, false);
    assert.equal((await request('GET', path+'/unlock', { origin:vaultOrigin })).ok, false);
    assert.equal((await request('POST', path+'/other', { origin:vaultOrigin })).ok, false);
    assert.equal((await request('POST', path+'/unlock', { origin:vaultOrigin, challenge:null, unexpected:'synthetic' })).ok, false);
    assert.equal(calls.length, 0);
    assert.equal((await request('POST', path+'/unlock', { origin:vaultOrigin, challenge:null })).ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], origin);
    assert.deepEqual(JSON.parse(calls[0][1].body), { origin:vaultOrigin, challenge:null });
    assert.equal(calls[0][1].headers['x-getrich-vault-unlock'], '1');
  } finally { client.close(); }
});
