import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';
import { routes } from '../app/contracts/http/routes.mjs';
import { apiOperationMetadata } from '../app/contracts/http/api-operation-metadata.gen.mjs';
import { operationSchemaLoader } from '../app/frontend/src/generated/api/validation-loader.gen.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const openapi = JSON.parse(readFileSync(join(root, 'app/contracts/openapi.json'), 'utf8'));
const generatedAccountOperations = new Set();
const generatedOpenApiOperations = new Set();
const seen = new Set();
const specs = new Map();
for (const [path, item] of Object.entries(openapi.paths)) {
  for (const [method, operation] of Object.entries(item)) {
    if (!['get', 'head', 'post', 'put', 'patch', 'delete', 'options', 'trace'].includes(method))
      continue;
    const id = operation.operationId;
    assert(
      id && !generatedOpenApiOperations.has(id),
      path + ': missing or duplicate operationId ' + id,
    );
    const key = method.toUpperCase() + ' ' + path;
    assert(!seen.has(key), 'Duplicate HTTP contract: ' + key);
    seen.add(key);
    generatedOpenApiOperations.add(id);
    if (path.startsWith('/api/account/')) generatedAccountOperations.add(id);
    assert(path.startsWith('/api/'), id + ': expected app API path');
    const parameters = [...(item.parameters ?? []), ...(operation.parameters ?? [])];
    const pathParameters = parameters.filter((p) => p.in === 'path');
    const placeholders = [...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]).sort();
    assert.deepEqual(
      pathParameters.map((p) => p.name).sort(),
      placeholders,
      id + ': path parameters must match URL placeholders',
    );
    assert(
      pathParameters.every((p) => p.required === true),
      id + ': path parameters must be required',
    );
    specs.set(id, { path, method, parameters, operation });
  }
}
assert.deepEqual(
  Object.keys(apiOperationMetadata).sort(),
  [...generatedOpenApiOperations].sort(),
  'Generated operation metadata coverage drift',
);
assert.deepEqual(
  Object.keys(routes).sort(),
  [...generatedOpenApiOperations].sort(),
  'Route metadata must derive every OpenAPI operation',
);

for (const [id, { path, method, parameters, operation }] of specs) {
  const metadata = apiOperationMetadata[id];
  const route = routes[id];
  assert.equal(metadata.method, method.toUpperCase(), id + ': method metadata drift');
  assert.equal(metadata.path, path, id + ': path metadata drift');
  assert.equal(route.method, metadata.method, id + ': route method drift');
  assert.equal(route.path, metadata.path, id + ': route path drift');
  assert.equal(route.transport, metadata.transport, id + ': route transport drift');
  assert.deepEqual(
    Object.keys(metadata.queryTypes ?? {}).sort(),
    parameters
      .filter((p) => p.in === 'query')
      .map((p) => p.name)
      .sort(),
    id + ': missing query metadata',
  );
  assert.deepEqual(
    Object.keys(metadata.pathTypes ?? {}).sort(),
    parameters
      .filter((p) => p.in === 'path')
      .map((p) => p.name)
      .sort(),
    id + ': missing path metadata',
  );
  const bodyMedia = Object.keys(operation.requestBody?.content ?? {});
  assert.deepEqual(metadata.bodyContentTypes, bodyMedia, id + ': request media drift');
  assert.equal(
    metadata.bodyRequired,
    operation.requestBody?.required === true,
    id + ': request body required drift',
  );

  const loader = operationSchemaLoader(id);
  assert(loader && typeof loader.load === 'function', id + ': missing lazy validator registry');
  const schemas = await loader.load();
  assert.equal(
    !!schemas.body?.safeParse,
    bodyMedia.includes('application/json'),
    id + ': JSON request validator coverage',
  );
  assert.equal(
    !!schemas.query?.safeParse,
    parameters.some((p) => p.in === 'query'),
    id + ': query validator coverage',
  );
  assert.equal(
    !!schemas.path?.safeParse,
    parameters.some((p) => p.in === 'path'),
    id + ': path validator coverage',
  );
  assert.equal(schemas.bodyRequired, metadata.bodyRequired, id + ': body-required mismatch');
  assert.deepEqual(schemas.bodyContentTypes, bodyMedia, id + ': body media mismatch');
  assert.deepEqual(
    schemas.queryTypes ?? {},
    metadata.queryTypes ?? {},
    id + ': query scalar types mismatch',
  );
  assert.deepEqual(
    schemas.pathTypes ?? {},
    metadata.pathTypes ?? {},
    id + ': path scalar types mismatch',
  );
  assert.equal(
    loader.parallelRead,
    ['get', 'head'].includes(method) && !bodyMedia.length && !schemas.query && !schemas.path,
    id + ': unsafe parallel request validation',
  );
  assert.deepEqual(
    Object.keys(schemas.responses).sort(),
    Object.keys(operation.responses).sort(),
    id + ': response status coverage',
  );
  const specific = Object.entries(operation.responses)
    .filter(
      ([status, response]) =>
        !status.startsWith('2') &&
        Object.values(response.content ?? {}).some(
          (media) =>
            media.schema?.$ref && media.schema.$ref !== '#/components/schemas/ApiErrorResponse',
        ),
    )
    .map(([status]) => status);
  assert.deepEqual(
    loader.specificErrorStatuses,
    specific,
    id + ': specific error metadata coverage',
  );
  for (const [status, response] of Object.entries(operation.responses)) {
    const actual = schemas.responses[status];
    const media = Object.keys(response.content ?? {});
    assert.deepEqual(actual.contentTypes, media, id + ': media drift for status ' + status);
    const expected =
      media.length === 0
        ? status.startsWith('3')
          ? 'redirect'
          : 'empty'
        : media.includes('text/event-stream')
          ? 'sse'
          : media.some((type) => type === 'application/json' || type.endsWith('+json'))
            ? 'json'
            : 'binary';
    assert.equal(actual.transport, expected, id + ': transport drift for status ' + status);
    assert.equal(
      !!actual.schema?.safeParse,
      ['json', 'sse'].includes(expected),
      id + ': validator missing for status ' + status,
    );
  }
}

const vaultBoundary = 'app/frontend/src/services/integrations/vaultwarden-account-contract.ts';
const sseParser = 'app/frontend/src/services/agent/sse-parser.ts';
const pushWorker = 'app/frontend/public/mail-push-sw.js';
let seenPushProbe = false;
const seenVaultBoundary = new Set();
const vaultPaths = new Map([
  ['/api/account/integrations/vaultwarden/unlock', ['POST', 'vaultwardenUnlock']],
  ['/api/account/integrations/vaultwarden/pin', ['POST', 'vaultwardenPinUpdate']],
  ['/api/account/integrations/vaultwarden', ['PUT', 'vaultwardenConfigUpdate']],
]);
for (const [path, [method, id]] of vaultPaths) {
  assert.equal(apiOperationMetadata[id]?.path, path, id + ': vault account path drift');
  assert.equal(apiOperationMetadata[id]?.method, method, id + ': vault account method drift');
}
function allowedGeneratedImport(node, file) {
  if (node.type !== 'ImportDeclaration') return false;
  if (file === sseParser)
    return (
      node.source.value === '../../generated/api/validation-loader.gen.ts' &&
      node.specifiers.length === 1 &&
      node.specifiers[0].type === 'ImportSpecifier' &&
      node.specifiers[0].imported.name === 'operationSchemaLoader'
    );
  if (file === vaultBoundary)
    return (
      node.source.value === '../../generated/api/validation-registry-vault.gen.ts' &&
      node.specifiers.length === 1 &&
      node.specifiers[0].type === 'ImportDefaultSpecifier' &&
      node.specifiers[0].local.name === 'vaultRegistry'
    );
  return false;
}
function scan(node, file, parent) {
  if (!node || typeof node !== 'object') return;
  // The standalone worker must verify the active subscription with no page
  // open. Permit exactly one header-only probe of the generated status path.
  if (file === pushWorker && node.type === 'CallExpression' && node.callee.name === 'fetch') {
    assert(!seenPushProbe && node.arguments.length === 2, 'Unexpected push worker request');
    const [url, options] = node.arguments;
    assert.equal(url.type, 'StringLiteral');
    assert.equal(url.value, apiOperationMetadata.pushStatus.path);
    assert.equal(options.type, 'ObjectExpression');
    const required = new Map(Object.entries({
      method: 'HEAD', mode: 'same-origin', credentials: 'same-origin',
      cache: 'no-store', redirect: 'error', signal: null,
    }));
    for (const property of options.properties) {
      assert(property.type === 'ObjectProperty' && !property.computed && !property.shorthand);
      const key = property.key.name;
      assert(required.has(key), 'Unexpected or duplicate push probe option');
      if (key !== 'signal') {
        assert.equal(property.value.type, 'StringLiteral');
        assert.equal(property.value.value, required.get(key));
      }
      required.delete(key);
    }
    assert.equal(required.size, 0, 'Missing push probe option');
    seenPushProbe = true;
    return scan(options, file, node);
  }
  if (
    file === vaultBoundary &&
    node.type === 'IfStatement' &&
    node.test.type === 'LogicalExpression'
  ) {
    const { left, right, operator } = node.test;
    const statement =
      node.consequent.type === 'BlockStatement' ? node.consequent.body[0] : node.consequent;
    if (
      operator === '&&' &&
      left.type === 'BinaryExpression' &&
      right.type === 'BinaryExpression' &&
      left.left.name === 'method' &&
      right.left.name === 'path'
    ) {
      assert.equal(left.operator, '===');
      assert.equal(right.operator, '===');
      const path = right.right.value;
      const mapping = vaultPaths.get(path);
      assert(
        mapping && !seenVaultBoundary.has(path),
        'Unexpected or duplicate Vault account mapping',
      );
      assert.equal(left.right.value, mapping[0], 'Vault account method mismatch');
      assert(
        statement?.type === 'ReturnStatement' &&
          statement.argument?.type === 'MemberExpression' &&
          statement.argument.object.name === 'vaultRegistry' &&
          !statement.argument.computed &&
          statement.argument.property.name === mapping[1],
        'Vault account operation mismatch',
      );
      seenVaultBoundary.add(path);
    }
  }
  if (
    node.type === 'CallExpression' &&
    node.callee.name === 'requestApi' &&
    node.arguments[1]?.type === 'ObjectExpression'
  ) {
    const valid = new Set(['query', 'payload', 'signal', 'keepalive']);
    for (const prop of node.arguments[1].properties) {
      if (prop.type !== 'ObjectProperty' || prop.computed) continue;
      const name = prop.key.name ?? prop.key.value;
      assert(
        valid.has(name),
        file + ':' + prop.loc.start.line + ': unknown requestApi option ' + name,
      );
    }
  }
  const here = file + ':' + (node.loc?.start.line ?? 1);
  // Catch direct, aliased and property-based references to the browser's network primitives.
  const network = new Set(['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'sendBeacon']);
  if (
    node.type === 'Identifier' &&
    network.has(node.name) &&
    !(
      parent?.type === 'ObjectProperty' &&
      parent.key === node &&
      !parent.computed &&
      !parent.shorthand
    )
  )
    throw new Error(here + ': use services/http-client.ts instead of ' + node.name);
  if (
    node.type === 'ImportDeclaration' ||
    node.type === 'ExportNamedDeclaration' ||
    node.type === 'ExportAllDeclaration' ||
    node.type === 'ImportExpression'
  ) {
    const from = node.source?.value;
    assert(
      !/(^|\/)generated\/api(?:\/|$)/.test(from ?? '') ||
        node.importKind === 'type' ||
        node.exportKind === 'type' ||
        allowedGeneratedImport(node, file),
      here + ': generated SDK requests belong in the shared HTTP client',
    );
  }
  if (node.type === 'StringLiteral' || node.type === 'TemplateElement') {
    const value = node.type === 'StringLiteral' ? node.value : node.value.cooked;
    if (
      network.has(value) &&
      (parent?.type?.includes('MemberExpression') || parent?.type === 'ObjectProperty')
    )
      throw new Error(here + ': do not bypass the shared HTTP client');
    if (
      /^(?:https?:\/\/[^/]+)?\/api\//.test(value ?? '') &&
      !(file === vaultBoundary && vaultPaths.has(value))
    )
      throw new Error(here + ': use the route ID, not the API URL');
    if (
      node.type === 'StringLiteral' &&
      parent?.callee?.name === 'requestAccountOperation' &&
      parent.arguments?.[0] === node
    ) {
      assert(
        generatedAccountOperations.has(value),
        here + ': unknown Rust account operation: ' + value,
      );
    }
    if (
      node.type === 'StringLiteral' &&
      parent?.callee?.name === 'requestGeneratedOperation' &&
      parent.arguments?.[0] === node
    ) {
      assert(generatedOpenApiOperations.has(value), here + ': unknown OpenAPI operation: ' + value);
    }
    if (
      node.type === 'StringLiteral' &&
      ['requestApi', 'request'].includes(parent?.callee?.name) &&
      parent.arguments?.[0] === node
    )
      assert(Object.hasOwn(routes, value), here + ': unknown API contract: ' + value);
  }
  for (const [key, value] of Object.entries(node)) {
    if (['loc', 'comments', 'tokens', 'errors'].includes(key)) continue;
    if (Array.isArray(value)) value.forEach((child) => scan(child, file, node));
    else if (value && typeof value === 'object') scan(value, file, node);
  }
}

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (/\.[cm]?[jt]sx?$/.test(path)) {
      const file = relative(root, path).replaceAll('\\', '/');
      if (
        file === 'app/frontend/src/services/http-client.ts' ||
        // The dedicated SDK/secret worker cannot route plaintext credentials
        // via the normal React request layer. Its self-contained transport is
        // deliberately restricted to Vaultwarden and two fixed account routes.
        [
          'app/frontend/src/features/vault/worker/sdk.js',
          'app/frontend/src/features/vault/worker/auth-diagnostics.js',
          'app/frontend/src/features/vault/worker/native-worker.js',
          'app/frontend/src/features/vault/worker/desktop-transport.js',
          'app/frontend/src/services/integrations/vaultwarden-session.ts',
        ].includes(file) ||
        file.startsWith('app/frontend/src/generated/api/') ||
        file.endsWith('.d.ts') ||
        file.endsWith('.d.mts')
      )
        continue;
      scan(
        parse(readFileSync(path, 'utf8'), {
          sourceType: 'unambiguous',
          plugins: ['jsx', 'typescript'],
        }),
        file,
      );
    }
  }
}
walk(join(root, 'app/frontend/src'));
walk(join(root, 'app/frontend/public'));
assert(seenPushProbe, 'Push subscription binding probe missing');
assert.equal(seenVaultBoundary.size, vaultPaths.size, 'Vault account mapping coverage drift');

const sdkText = readFileSync(join(root, 'app/frontend/src/generated/api/sdk.gen.ts'), 'utf8');
for (const id of generatedOpenApiOperations) {
  assert(sdkText.includes(`export const ${id} =`), `${id}: missing generated SDK operation`);
}
console.log(
  'Checked ' +
    seen.size +
    ' unique API contracts, generated Body/Query/Path, per-status JSON/SSE/binary responses, lazy validator coverage, and frontend network boundaries.',
);
