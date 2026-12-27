import assert from 'node:assert/strict';
import { readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dir = join(root, 'app/frontend/src/generated/api');
const openapi = JSON.parse(readFileSync(join(root, 'app/contracts/openapi.json'), 'utf8'));
const normalize = (value) => value.replaceAll('\r\n', '\n');
const source = normalize(readFileSync(join(dir, 'zod.gen.ts'), 'utf8'));
const generated = '// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.\n';
const prefix = 'validation-';
const check = process.argv.includes('--check');
const ast = parse(source, { sourceType: 'module', plugins: ['typescript'] });
const declarations = new Map();
const families = new Map();
const outputs = new Map();

for (const node of ast.program.body) {
  if (node.type === 'ImportDeclaration') {
    assert.equal(node.source.value, 'zod', 'Unexpected generated validator import');
    continue;
  }
  const decl = node.declaration;
  assert(decl?.type === 'VariableDeclaration' && decl.declarations.length === 1 &&
    decl.declarations[0].id.type === 'Identifier', 'Review unsupported generated validator structure');
  const [{ id, init }] = decl.declarations;
  declarations.set(id.name, { init, groups: new Set(), text: source.slice(node.start, node.end) });
}

function references(node, refs = new Set()) {
  if (!node || typeof node !== 'object') return refs;
  if (node.type === 'Identifier' && declarations.has(node.name)) refs.add(node.name);
  for (const [key, child] of Object.entries(node)) {
    if (['loc', 'extra', 'comments', 'leadingComments', 'trailingComments'].includes(key)) continue;
    if (Array.isArray(child)) child.forEach((entry) => references(entry, refs));
    else references(child, refs);
  }
  return refs;
}

for (const entry of declarations.values()) entry.refs = references(entry.init);
function mark(name, family) {
  const entry = declarations.get(name);
  assert(entry, 'Missing generated validator: ' + name);
  if (entry.groups.has(family)) return;
  entry.groups.add(family);
  for (const ref of entry.refs) mark(ref, family);
}

// These four checks are synchronous: cached responses and foreground events.
for (const name of ['zWorkspaceNotificationEvent', 'zMailAccountsResponse', 'zSocialInboxConfiguration']) {
  mark(name, 'core');
}

function groupFor(path) {
  const accountPath = path.replace(/^\/api\/account\//, '');
  if (accountPath.startsWith('crm/')) return 'crm';
  if (accountPath.startsWith('tasks')) return 'tasks';
  if (accountPath.startsWith('agent/')) return 'assistant';
  if (accountPath.startsWith('chat/')) return 'chat';
  if (accountPath.startsWith('webdav/')) return 'webdav';
  if (accountPath.startsWith('mail-translation/') || path.startsWith('/api/mail/')) return 'mail';
  if (accountPath.startsWith('integrations/') || path.startsWith('/api/integrations/')) return 'integrations';
  return 'account';
}

for (const [path, operations] of Object.entries(openapi.paths)) {
  for (const [method, { operationId: id }] of Object.entries(operations)) {
    if (!id) continue;
    const stem = 'z' + id[0].toUpperCase() + id.slice(1);
    const response = [stem + 'Response2', stem + 'Response'].find((name) => declarations.has(name));
    const body = declarations.has(stem + 'Body') ? stem + 'Body' : null;
    if (!response) continue; // Redirects and binary-only operations are not JSON validators.
    const family = groupFor(path);
    mark(response, family);
    if (body) mark(body, family);
    if (!families.has(family)) families.set(family, []);
    families.get(family).push({ id, response, body, parallelRead: method === 'get' || method === 'head' });
  }
}

const schemaPath = (family) => prefix + 'schema-' + family + '.gen.ts';
const registryPath = (family) => prefix + 'registry-' + family + '.gen.ts';
const bucket = (name) => {
  const { groups } = declarations.get(name);
  // Dependencies always belong to a superset of the consumer groups. "core"
  // therefore has no dependency on the remote-only common validators.
  return groups.has('core') ? 'core' : groups.size > 1 ? 'common' : [...groups][0];
};
function imports(names, current) {
  const refs = new Map();
  for (const name of new Set(names)) {
    const imported = bucket(name);
    if (imported === current) continue;
    assert(imported);
    if (!refs.has(imported)) refs.set(imported, []);
    refs.get(imported).push(name);
  }
  return [...refs].sort(([a], [b]) => a.localeCompare(b))
    .map(([family, bindings]) => `import { ${bindings.sort().join(', ')} } from './${schemaPath(family)}';\n`)
    .join('');
}

for (const family of ['core', 'common', ...families.keys()]) {
  const nodes = [...declarations].filter(([name]) => bucket(name) === family).map(([, entry]) => entry);
  if (!nodes.length) continue;
  outputs.set(schemaPath(family), generated + "import * as z from 'zod';\n" +
    imports(nodes.flatMap((entry) => [...entry.refs]), family) + '\n' +
    nodes.map((entry) => entry.text).join('\n\n') + '\n');
}

const loader = [];
const operations = [];
for (const [family, rows] of [...families].sort(([a], [b]) => a.localeCompare(b))) {
  rows.sort((a, b) => a.id.localeCompare(b.id));
  outputs.set(registryPath(family), generated +
    imports(rows.flatMap(({ response, body }) => body ? [response, body] : [response])) +
    '\nexport default {\n' +
    rows.map(({ id, response, body }) => `  ${JSON.stringify(id)}: { response: ${response}${body ? ', body: ' + body : ''} },\n`).join('') +
    '};\n');
  loader.push(`  ${family}: () => import('./${registryPath(family)}'),\n`);
  operations.push(...rows.map(({ id, parallelRead }) => `  ${JSON.stringify(id)}: ['${family}', ${parallelRead}],\n`));
}
outputs.set(prefix + 'loader.gen.ts', generated +
  `type Schema = { safeParse: (value: unknown) => { success: boolean } };\n` +
  `type OperationSchemas = { response: Schema; body?: Schema };\n` +
  `const load = {\n${loader.join('')}};\n` +
  `const groups: Record<string, readonly [keyof typeof load, boolean]> = {\n${operations.sort().join('')}};\n` +
  `export function operationSchemaLoader(id: string) {\n` +
  `  const entry = Object.hasOwn(groups, id) ? groups[id] : undefined;\n` +
  `  if (!entry) return undefined;\n` +
  `  const [group, parallelRead] = entry;\n` +
  `  return { parallelRead, load: async (): Promise<OperationSchemas> => {\n` +
  `    const registry: Record<string, OperationSchemas> = (await load[group]()).default;\n` +
  `    return registry[id];\n` +
  `  } };\n}\n`);

for (const [name, text] of outputs) {
  if (check) assert.equal(normalize(readFileSync(join(dir, name), 'utf8')), normalize(text), 'Stale generated file: ' + name);
  else writeFileSync(join(dir, name), text);
}
for (const name of readdirSync(dir)) {
  if (!name.startsWith(prefix) || !name.endsWith('.gen.ts') || outputs.has(name)) continue;
  if (check) throw new Error('Obsolete generated file: ' + name);
  unlinkSync(join(dir, name));
}
console.log(`Checked/generated ${operations.length} operation validators in ${families.size} lazy groups.`);
