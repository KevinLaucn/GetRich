import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import {
  requestAccountOperation,
  subscribeAccountSessionRejected,
} from '../../app/frontend/src/services/http-client.ts';
import { setActiveCacheScope } from '../../app/frontend/src/lib/query-client.ts';

test('lazy validator failures cannot mask HTTP rejection or allow an unvalidated success', async (t) => {
  // Controlled substitute for a chunk started in parallel with the API.
  // Keep it pending until both HTTP errors have reached their callers.
  const gate = Promise.withResolvers();
  const imported = Promise.withResolvers();
  const mockName = '__getrichLazyValidatorFixture';
  globalThis[mockName] = () => {
    imported.resolve();
    return gate.promise;
  };
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './validation-registry-account.gen.ts') {
        return nextResolve(
          `data:text/javascript,await globalThis.${mockName}(); export default {};`,
          context,
        );
      }
      return nextResolve(specifier, context);
    },
  });
  const unavailable = new TypeError('stale hashed validator chunk does not exist');
  // Also observe the test gate itself in case this run exits before import.
  void gate.promise.catch(() => {});
  t.after(() => {
    gate.reject(unavailable);
    hooks.deregister();
    delete globalThis[mockName];
  });

  let status = 401;
  const transport = t.mock.method(globalThis, 'fetch', async () => {
    if (status === 401) return Response.json({ error: 'login_required' }, { status });
    if (status === 429) {
      return Response.json({ error: 'rate_limited' }, { status, headers: { 'Retry-After': '19' } });
    }
    return Response.json({ example: 'HTTP success still requires a validator' });
  });
  let rejectedSessions = 0;
  t.after(subscribeAccountSessionRejected(() => ++rejectedSessions));
  const timeout = AbortSignal.timeout(3000);
  const httpFailure = requestAccountOperation('accountSession', { signal: timeout });
  const httpRejected = assert.rejects(httpFailure, { status: 401, code: 'login_required' });
  await imported.promise;
  // If the transport path erroneously awaits the chunk, let the test fail
  // cleanly rather than leaving a dangling unresolved import.
  const failDeadline = new Promise((_, reject) => {
    timeout.addEventListener('abort', () => reject(timeout.reason), { once: true });
  });
  await Promise.race([httpRejected, failDeadline]);
  assert.equal(rejectedSessions, 1);
  status = 429;
  await Promise.race([
    assert.rejects(requestAccountOperation('accountSession'), {
      status: 429,
      code: 'rate_limited',
      retryAfter: 19,
    }),
    failDeadline,
  ]);

  status = 200;
  const unvalidated = assert.rejects(
    requestAccountOperation('accountSession'),
    (error) => error === unavailable,
  );
  gate.reject(unavailable);
  await unvalidated;
  assert.equal(transport.mock.callCount(), 3);
  await assert.rejects(requestAccountOperation('accountLogout'), (error) => error === unavailable);
  assert.equal(transport.mock.callCount(), 3, 'mutation must not dispatch without its validator');
  status = 401;
  await assert.rejects(requestAccountOperation('accountSession'), {
    status: 401,
    code: 'login_required',
  });
  assert.equal(transport.mock.callCount(), 4);
  assert.equal(rejectedSessions, 2, 'already-failed chunk must not hide later session expiry');
  setActiveCacheScope({
    serverOrigin: 'http://localhost',
    accountEmail: 'one@example.test',
    dataSource: 'live',
  });
  const stale = requestAccountOperation('accountSession');
  setActiveCacheScope({
    serverOrigin: 'http://localhost',
    accountEmail: 'two@example.test',
    dataSource: 'live',
  });
  await assert.rejects(stale, { name: 'AbortError' });
  assert.equal(
    transport.mock.callCount(),
    4,
    'a switch during SDK request preparation must stop dispatch',
  );
});
