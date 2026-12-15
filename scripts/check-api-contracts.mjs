import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';
import { findRoute, routes } from '../app/contracts/http/routes.mjs';
import {
  mailReadPaths,
  mailWritePaths,
} from '../app/backend/legacy-node/src/modules/integrations/nylas-mail-api.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const openapi = JSON.parse(readFileSync(join(root, 'app/contracts/openapi.json'), 'utf8'));
const generatedAccountOperations = new Set(
  Object.entries(openapi.paths).flatMap(([path, methods]) =>
    path.startsWith('/api/account/') ? Object.values(methods).map((operation) => operation.operationId).filter(Boolean) : [],
  ),
);
const seen = new Set();
for (const [id, route] of Object.entries(routes)) {
  const key = route.method + ' ' + route.path;
  assert(!seen.has(key), 'Duplicate HTTP contract: ' + key);
  seen.add(key);
  assert.equal(findRoute(route.method, route.path), route);
  assert(route.path.startsWith('/api/'), id + ': expected app API path');
  assert(route.query?.safeParse, id + ': query schema required');
  assert(
    route.transport === 'json'
      ? route.response?.safeParse
      : ['sse', 'redirect', 'binary'].includes(route.transport),
    id + ': expected a response schema or a registered non-JSON transport',
  );
  if (['PATCH', 'PUT'].includes(route.method))
    assert(route.body?.safeParse, id + ': body schema required');
}
const read = new Set(mailReadPaths);
const write = new Set([...mailWritePaths, '/mail/sync-retry', '/mail/resync']);
for (const route of Object.values(routes)) {
  const prefix = '/api/integrations/nylas';
  if (!route.path.startsWith(prefix + '/mail/')) continue;
  assert(
    (route.method === 'GET' ? read : write).delete(route.path.slice(prefix.length)),
    'No matching mail handler: ' + route.path,
  );
}
assert.deepEqual([...read, ...write], [], 'Mail API handler missing shared contract');

// Account handlers dispatch by the real operation ID. Read the switch, not a second registry.
const accountSource = readFileSync(join(root, 'app/backend/legacy-node/src/modules/account/local-account.mjs'), 'utf8');
const accountBranches = [];
function findAccountBranches(node) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'SwitchStatement' && node.discriminant.name === 'operation') {
    accountBranches.push(...node.cases.filter(({ test }) => test).map(({ test }) => test.value));
    return;
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach(findAccountBranches);
    else if (value && typeof value === 'object') findAccountBranches(value);
  }
}
findAccountBranches(parse(accountSource, { sourceType: 'module' }));
assert.deepEqual(accountBranches.sort(), Object.keys(routes).filter((id) =>
  routes[id].path.startsWith('/api/account/')).sort(), 'Account routes and dispatch must match');


function scan(node, file, parent) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'CallExpression' && node.callee.name === 'requestApi' &&
      node.arguments[1]?.type === 'ObjectExpression') {
    const valid = new Set(['query', 'payload', 'signal', 'keepalive']);
    for (const prop of node.arguments[1].properties) {
      if (prop.type !== 'ObjectProperty' || prop.computed) continue;
      const name = prop.key.name ?? prop.key.value;
      assert(valid.has(name), file + ':' + prop.loc.start.line + ': unknown requestApi option ' + name);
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
  if (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' ||
      node.type === 'ExportAllDeclaration' || node.type === 'ImportExpression') {
    const from = node.source?.value;
    assert(!/(^|\/)generated\/api(?:\/|$)/.test(from ?? '') ||
      node.importKind === 'type' || node.exportKind === 'type',
      here + ': generated SDK requests belong in the shared HTTP client');
  }
  if (node.type === 'StringLiteral' || node.type === 'TemplateElement') {
    const value = node.type === 'StringLiteral' ? node.value : node.value.cooked;
    if (
      network.has(value) &&
      (parent?.type?.includes('MemberExpression') || parent?.type === 'ObjectProperty')
    )
      throw new Error(here + ': do not bypass the shared HTTP client');
    if (/^(?:https?:\/\/[^/]+)?\/api\//.test(value ?? ''))
      throw new Error(here + ': use the route ID, not the API URL');
    if (node.type === 'StringLiteral' && parent?.callee?.name === 'requestAccountOperation' &&
        parent.arguments?.[0] === node) {
      assert(generatedAccountOperations.has(value), here + ': unknown Rust account operation: ' + value);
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
      const file = relative(root, path);
      if (
        file === 'app/frontend/src/services/http-client.ts' ||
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

const sdkText = readFileSync(join(root, 'app/frontend/src/generated/api/sdk.gen.ts'), 'utf8');
for (const id of generatedAccountOperations) {
  assert(sdkText.includes(`export const ${id} =`), `${id}: missing generated account SDK operation`);
}
for (const [id, route] of Object.entries(routes)) {
  const pathSpec = openapi.paths?.[route.path];
  assert(pathSpec, `${id}: missing OpenAPI path ${route.path} in app/contracts/openapi.json`);
  const methodKey = route.method.toLowerCase();
  const operation = pathSpec[methodKey];
  assert(operation, `${id}: missing OpenAPI method ${route.method} ${route.path}`);
  assert.equal(operation.operationId, id, `${id}: operation ID drift`);
  // The OAuth redirect is external; its provider parameters were not in the
  // historical browser contract. All first-party callers still need parity.
  if (route.transport !== 'redirect') {
    const expected = Object.entries(route.query.shape)
      .map(([name, schema]) => [name, !schema.safeParse(undefined).success]).sort();
    const actual = (operation.parameters ?? []).filter((p) => p.in === 'query')
      .map((p) => [p.name, p.required === true]).sort();
    assert.deepEqual(actual, expected, `${id}: Rust OpenAPI query fields differ from the legacy API`);
  }
  assert(
    sdkText.includes(`export const ${id} =`),
    `${id}: missing generated @hey-api/openapi-ts SDK function in app/frontend/src/generated/api/sdk.gen.ts`,
  );
}
console.log(
  'Checked ' +
    seen.size +
    ' API contracts, utoipa-axum OpenAPI parity, @hey-api/openapi-ts SDK parity, and frontend network boundaries.',
);
