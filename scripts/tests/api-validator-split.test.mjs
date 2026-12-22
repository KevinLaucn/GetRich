import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as all from '../../app/frontend/src/generated/api/zod.gen.ts';
import { operationSchemaLoader } from '../../app/frontend/src/generated/api/validation-loader.gen.ts';
import { requestAccountOperation } from '../../app/frontend/src/services/http-client.ts';

test('lazy API groups preserve every original generated response/body validator', async () => {
  const { paths } = JSON.parse(readFileSync(new URL('../../app/contracts/openapi.json', import.meta.url), 'utf8'));
  const sample = [undefined, null, {}, [], { email: 'qa@example.test', isSuperAdmin: false }, { items: [] }];
  for (const [method, { operationId: id }] of Object.values(paths).flatMap(Object.entries)) {
    if (!id) continue;
    const key = 'z' + id[0].toUpperCase() + id.slice(1);
    const old = all[key + 'Response2'] ?? all[key + 'Response'];
    const loader = operationSchemaLoader(id);
    const next = await loader?.load();
    if (!old) {
      assert.equal(next, undefined, id);
      continue;
    }
    assert.ok(next?.response, id);
    assert.equal(loader.parallelRead, method === 'get' || method === 'head', id);
    for (const value of sample) assert.deepEqual(next.response.safeParse(value), old.safeParse(value), id);
    const body = all[key + 'Body'];
    assert.equal(Boolean(next.body), Boolean(body), id);
    if (body) {
      for (const value of sample) assert.deepEqual(next.body.safeParse(value), body.safeParse(value), id);
    }
  }
  assert.equal(await operationSchemaLoader('constructor'), undefined);
  assert.equal(await operationSchemaLoader('unknownOperation'), undefined);
});


test('split validators still reject malformed reads and prevent invalid writes', async (t) => {
  const transport = t.mock.method(globalThis, 'fetch', async () => Response.json({ unexpected: true }));
  await assert.rejects(requestAccountOperation('tasksCreate', { body: {} }), {
    status: 400,
    code: 'invalid_request',
  });
  assert.equal(transport.mock.callCount(), 0);
  await assert.rejects(requestAccountOperation('crmSearchRecords', { query: { q: 'fixture' } }), {
    status: 502,
    code: 'invalid_response',
  });
  assert.equal(transport.mock.callCount(), 1);
});
