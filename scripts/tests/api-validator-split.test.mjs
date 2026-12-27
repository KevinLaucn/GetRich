import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as all from '../../app/frontend/src/generated/api/zod.gen.ts';
import { operationSchemaLoader } from '../../app/frontend/src/generated/api/validation-loader.gen.ts';
import { requestAccountOperation } from '../../app/frontend/src/services/http-client.ts';

test('lazy API groups retain exact generated status/body validators and strengthen only wire constraints', async () => {
  const { paths } = JSON.parse(
    readFileSync(new URL('../../app/contracts/openapi.json', import.meta.url), 'utf8'),
  );
  const sample = [
    undefined,
    null,
    {},
    [],
    { email: 'qa@example.test', isSuperAdmin: false },
    { items: [] },
  ];
  const assertNoWeakening = (next, original, id) => {
    assert(original?.safeParse && next?.safeParse, id);
    // Splitter explicitly enforces closed DTOs and safe JSON numbers. Raw
    // Hey API validators may accept unknown fields or coerce strings/bools, so
    // equal Zod issue lists or acceptance for invalid extras is not desirable.
    for (const value of sample) {
      if (!original.safeParse(value).success)
        assert.equal(next.safeParse(value).success, false, id);
    }
  };
  for (const [method, operation] of Object.values(paths).flatMap(Object.entries)) {
    const id = operation.operationId;
    if (!id) continue;
    const key = 'z' + id[0].toUpperCase() + id.slice(1);
    const loader = operationSchemaLoader(id);
    assert(loader, id);
    const next = await loader.load();
    assert.equal(
      loader.parallelRead,
      (method === 'get' || method === 'head') &&
        !next.bodyContentTypes.length &&
        !next.query &&
        !next.path,
      id,
    );
    assert.deepEqual(
      Object.keys(next.responses).sort(),
      Object.keys(operation.responses).sort(),
      id,
    );
    for (const [status, response] of Object.entries(operation.responses)) {
      const selected = next.responses[status];
      const media = response.content ?? {};
      const contract = media['application/json'] ?? media['text/event-stream'];
      assert.equal(Boolean(selected.schema), Boolean(contract?.schema), id + ':' + status);
      if (contract?.schema) {
        const name = 'z' + contract.schema.$ref.split('/').at(-1);
        assertNoWeakening(selected.schema, all[name + 'Readable'] ?? all[name], id + ':' + status);
      }
    }
    const body = operation.requestBody?.content?.['application/json'];
    assert.equal(Boolean(next.body), Boolean(body), id);
    if (body) assertNoWeakening(next.body, all[key + 'Body2'] ?? all[key + 'Body'], id);
    assert.equal(
      Boolean(next.query),
      (operation.parameters ?? []).some((p) => p.in === 'query'),
      id,
    );
    assert.equal(
      Boolean(next.path),
      (operation.parameters ?? []).some((p) => p.in === 'path'),
      id,
    );
    if (next.query) assertNoWeakening(next.query, all[key + 'Query2'] ?? all[key + 'Query'], id);
    if (next.path) assertNoWeakening(next.path, all[key + 'Path2'] ?? all[key + 'Path'], id);
  }
  assert.equal(operationSchemaLoader('constructor'), undefined);
  assert.equal(operationSchemaLoader('unknownOperation'), undefined);
});

test('split validators still reject malformed reads and prevent invalid writes', async (t) => {
  const transport = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ unexpected: true }),
  );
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
