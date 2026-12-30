import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../../', import.meta.url));
const source = join(root, 'app/frontend/src/generated/api/zod.gen.ts');
const spec = join(root, 'app/contracts/openapi.json');
const splitter = join(root, 'scripts/build/split-api-validators.mjs');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'getrich-api-validator-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(source, join(dir, 'zod.gen.ts'));
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir');
  const run = (...args) =>
    spawnSync(process.execPath, [splitter, '--dir', dir, ...args], {
      cwd: root,
      encoding: 'utf8',
    });
  const generate = () => {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
  };
  const load = (name) => import(pathToFileURL(join(dir, name)).href);
  return { dir, run, generate, load };
}

test('generated runtime validators cover every operation and exact declared status/media', async (t) => {
  const f = fixture(t);
  f.generate();
  assert.equal(f.run('--check').status, 0);
  const { apiOperationMetadata: metadata } = await f.load('api-operation-metadata.gen.mjs');
  const { operationSchemaLoader: loader } = await f.load('validation-loader.gen.ts');
  const openapi = JSON.parse(readFileSync(spec, 'utf8'));
  let count = 0;
  for (const [path, item] of Object.entries(openapi.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      if (!operation.operationId) continue;
      count++;
      const id = operation.operationId;
      const route = metadata[id];
      assert.equal(route.method, method.toUpperCase());
      assert.equal(route.path, path);
      const entry = loader(id);
      const schemas = await entry.load();
      assert.deepEqual(
        Object.keys(schemas.responses).sort(),
        Object.keys(operation.responses).sort(),
      );
      assert.equal(
        entry.parallelRead,
        ['get', 'head'].includes(method) &&
          !schemas.bodyContentTypes.length &&
          !schemas.path &&
          !schemas.query,
      );
      for (const [status, response] of Object.entries(operation.responses)) {
        const actual = schemas.responses[status];
        assert.deepEqual(actual.contentTypes, Object.keys(response.content ?? {}));
        if (actual.transport === 'json' || actual.transport === 'sse')
          assert(actual.schema.safeParse);
        else assert.equal(actual.schema, undefined);
      }
    }
  }
  assert.equal(Object.keys(metadata).length, count);
  assert.equal(loader('missing-operation'), undefined);
  assert.equal(loader('__proto__'), undefined);
  assert.equal(metadata.mailDraftAttachmentUpload.transport, 'upload');
  assert.equal((await loader('mailDraftAttachmentUpload').load()).body, undefined);
  assert.deepEqual(
    (await loader('mailAttachment').load()).responses['200'].contentTypes.sort(),
    ['application/octet-stream', 'application/pdf', 'image/webp'].sort(),
  );
  assert.equal((await loader('postWebsiteHeartbeat').load()).responses['204'].transport, 'empty');
  assert(loader('pushAck').specificErrorStatuses.includes('409'));
  assert((await loader('pushAck').load()).responses['409'].schema.safeParse);
});

test('runtime generated schemas enforce closed DTO fields, safe JSON integer types and real query schemas', async (t) => {
  const f = fixture(t);
  f.generate();
  const { operationSchemaLoader: loader } = await f.load('validation-loader.gen.ts');
  const { zApiErrorResponse, zMailAttachmentQuery2, zForegroundMailEvent } = await f.load(
    'validation-schema-core.gen.ts',
  );
  assert(zForegroundMailEvent.safeParse);
  assert(zApiErrorResponse.safeParse({ error: 'busy', retryAfter: 4 }).success);
  for (const bad of ['4', true, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(zApiErrorResponse.safeParse({ error: 'busy', retryAfter: bad }).success, false);
  }
  const aliases = (await loader('mailAliases').load()).responses['200'].schema;
  assert(aliases.safeParse({ aliases: [], providerSenderName: null }).success);
  assert.equal(
    aliases.safeParse({ aliases: [], providerSenderName: null, undocumented: true }).success,
    false,
  );
  const query = {
    account: 'a'.repeat(64),
    thread: 'b'.repeat(64),
    message: 'c'.repeat(64),
    attachment: 'd'.repeat(64),
    maxBytes: 32,
  };
  assert(zMailAttachmentQuery2.safeParse(query).success);
  assert.equal(zMailAttachmentQuery2.safeParse({ ...query, maxBytes: '32' }).success, false);
  assert.equal(zMailAttachmentQuery2.safeParse({ account: 'a' }).success, false);
  const login = (await loader('accountLogin').load()).body;
  const loginValue = { email: 'admin@example.test', password: 'password' };
  assert(login.safeParse(loginValue).success);
  assert.equal(login.safeParse({ ...loginValue, unexpected: true }).success, false);
  const vault = (await loader('vaultwardenUnlock').load()).body;
  const unlockValue = { origin: 'https://vault.example.test', pin: '123456' };
  assert(vault.safeParse(unlockValue).success);
  assert.equal(vault.safeParse({ ...unlockValue, unexpected: true }).success, false);
  const schema = (await loader('agentRunsStream').load()).responses['200'].schema;
  const uuid = '65f51927-335a-40b7-b370-a9982e48522e';
  const event = {
    type: 'started',
    runId: uuid,
    sessionId: uuid,
    messageId: uuid,
    sequence: 1,
    timestamp: '2026-12-28T00:00:00Z',
  };
  assert(schema.safeParse(event).success);
  assert.equal(schema.safeParse({ ...event, sequence: '1' }).success, false);
  assert.equal(schema.safeParse({ ...event, sequence: true }).success, false);
});

test('generation fails closed on duplicate operation IDs, missing validators and stale metadata', (t) => {
  const f = fixture(t);
  const openapi = JSON.parse(readFileSync(spec, 'utf8'));
  const operations = Object.values(openapi.paths)
    .flatMap(Object.values)
    .filter((row) => row.operationId);
  operations[1].operationId = operations[0].operationId;
  const badSpec = join(f.dir, 'duplicate.json');
  writeFileSync(badSpec, JSON.stringify(openapi));
  const duplicate = f.run('--openapi', badSpec);
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, /duplicate operationId/);

  f.generate();
  const metadata = join(f.dir, 'api-operation-metadata.gen.mjs');
  writeFileSync(metadata, '// stale\n');
  assert.notEqual(f.run('--check').status, 0);
  f.generate();
  const zod = join(f.dir, 'zod.gen.ts');
  writeFileSync(
    zod,
    readFileSync(zod, 'utf8').replace(/^export const zAccountLoginBody = .*;$/m, ''),
  );
  const missing = f.run();
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /accountLogin: missing\/ambiguous generated Body/);
});
