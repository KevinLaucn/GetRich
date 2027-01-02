import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dirIndex = process.argv.indexOf('--dir');
const dir =
  dirIndex >= 0 ? process.argv[dirIndex + 1] : join(root, 'app/frontend/src/generated/api');
const specIndex = process.argv.indexOf('--openapi');
// Route metadata belongs to the shared contracts layer, not the frontend.
const metadataDir = dirIndex >= 0 ? dir : join(root, 'app/contracts/http');
const openapi = JSON.parse(
  readFileSync(
    specIndex >= 0 ? process.argv[specIndex + 1] : join(root, 'app/contracts/openapi.json'),
    'utf8',
  ),
);
const normalize = (value) => value.replaceAll('\r\n', '\n');
const source = normalize(readFileSync(join(dir, 'zod.gen.ts'), 'utf8'));
const generated =
  '// Generated from OpenAPI and @hey-api Zod by scripts/build/split-api-validators.mjs.\n';
const prefix = 'validation-';
const check = process.argv.includes('--check');
const ast = parse(source, { sourceType: 'module', plugins: ['typescript'] });
const declarations = new Map();
const components = openapi.components?.schemas ?? {};
const componentNames = new Set(Object.keys(components).map((name) => 'z' + name));
const componentRefs = (ref) => {
  assert(ref?.startsWith('#/components/schemas/'), 'Expected a named local OpenAPI schema: ' + ref);
  const name = ref
    .slice('#/components/schemas/'.length)
    .replaceAll('~1', '/')
    .replaceAll('~0', '~');
  assert(Object.hasOwn(components, name), 'Missing OpenAPI component: ' + name);
  return name;
};
function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const [key, child] of Object.entries(node)) {
    if (['loc', 'extra', 'comments', 'leadingComments', 'trailingComments'].includes(key)) continue;
    if (Array.isArray(child)) child.forEach((entry) => walk(entry, visit));
    else walk(child, visit);
  }
}

// Respect explicit Rust serde deny_unknown_fields. Hey API 0.99 emits ordinary
// Zod objects even for additionalProperties:false. Only named root schemas
// currently use this restriction; fail on any new unsupported nested use.
const strictNames = new Set(
  Object.entries(components)
    .filter(([, schema]) => schema.additionalProperties === false)
    .map(([name]) => 'z' + name),
);
const strictCount = { value: 0 };
walk(openapi, (schema) => {
  if (schema.additionalProperties === false) strictCount.value++;
});
assert.equal(
  strictCount.value,
  strictNames.size,
  'Nested additionalProperties:false needs explicit generated validator support',
);

const isMember = (node, prop) =>
  node?.type === 'MemberExpression' && !node.computed && node.property.name === prop;
const isCoerceBigInt = (node) =>
  node?.type === 'CallExpression' &&
  isMember(node.callee, 'bigint') &&
  isMember(node.callee.object, 'coerce') &&
  node.callee.object.object.name === 'z';
const isInBigIntChain = (node) =>
  isCoerceBigInt(node) ||
  (node?.type === 'CallExpression' &&
    node.callee?.type === 'MemberExpression' &&
    isInBigIntChain(node.callee.object));

function runtimeText(node, id, init) {
  const edits = [];
  const handledBounds = new Set();
  if (
    (strictNames.has(id) || strictNames.has(id.replace(/(?:Writable|Readable)$/, ''))) &&
    !(
      id === 'zEmptyObject' &&
      init?.type === 'CallExpression' &&
      isMember(init.callee, 'record') &&
      init.callee.object.name === 'z' &&
      isMember(init.arguments[1]?.callee, 'never')
    )
  ) {
    assert(
      init?.type === 'CallExpression' &&
        isMember(init.callee, 'object') &&
        init.callee.object.name === 'z',
      id + ': unsupported closed-object validator',
    );
    edits.push({
      start: init.callee.property.start,
      end: init.callee.property.end,
      text: 'strictObject',
    });
  }
  walk(init, (child) => {
    if (isCoerceBigInt(child)) {
      assert.equal(child.arguments.length, 0, 'Unexpected bigint coercion arguments');
      edits.push({ start: child.start, end: child.end, text: 'z.int()' });
    }
    if (
      child.type !== 'CallExpression' ||
      child.callee.type !== 'MemberExpression' ||
      !isInBigIntChain(child.callee.object)
    )
      return;
    const method = child.callee.property.name;
    const arg = child.arguments[0];
    if (arg?.type !== 'CallExpression' || arg.callee.name !== 'BigInt') return;
    assert(
      ['min', 'max', 'gte', 'lte'].includes(method) && arg.arguments.length === 1,
      id + ': unsupported bigint bound',
    );
    const value = BigInt(arg.arguments[0].value);
    const min = BigInt(Number.MIN_SAFE_INTEGER),
      max = BigInt(Number.MAX_SAFE_INTEGER);
    const lower = method === 'min' || method === 'gte';
    handledBounds.add(arg);
    // JSON.parse cannot preserve integers outside JS safe range. The original
    // int64 natural bounds are redundant once z.int() enforces safe integers.
    if ((lower && value < min) || (!lower && value > max)) {
      edits.push({ start: child.callee.object.end, end: child.end, text: '' });
    } else {
      assert(
        value >= min && value <= max,
        id + ': bigint bound cannot be represented by JSON number',
      );
      edits.push({ start: arg.start, end: arg.end, text: String(value) });
    }
  });
  walk(init, (child) => {
    if (child.type === 'CallExpression' && child.callee.name === 'BigInt')
      assert(handledBounds.has(child), id + ': unexpected bigint expression in validator');
  });
  let text = source.slice(node.start, node.end);
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    text = text.slice(0, edit.start - node.start) + edit.text + text.slice(edit.end - node.start);
  }
  return text;
}
const families = new Map();
const outputs = new Map();

for (const node of ast.program.body) {
  if (node.type === 'ImportDeclaration') {
    assert.equal(node.source.value, 'zod', 'Unexpected generated validator import');
    continue;
  }
  const decl = node.declaration;
  assert(
    decl?.type === 'VariableDeclaration' &&
      decl.declarations.length === 1 &&
      decl.declarations[0].id.type === 'Identifier',
    'Review unsupported generated validator structure',
  );
  const [{ id, init }] = decl.declarations;
  assert(!declarations.has(id.name), 'Duplicate generated validator: ' + id.name);
  declarations.set(id.name, { init, groups: new Set(), text: runtimeText(node, id.name, init) });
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

// Small synchronous boundaries: cached responses, foreground events, binary
// URL builder and the isolated Vault account worker.
for (const name of [
  'zWorkspaceNotificationEvent',
  'zMailAccountsResponse',
  'zSocialInboxConfiguration',
  'zForegroundMailEvent',
  'zApiErrorResponse',
]) {
  mark(name, 'core');
}

function groupFor(path) {
  const accountPath = path.replace(/^\/api\/account\//, '');
  if (accountPath.startsWith('crm/')) return 'crm';
  if (accountPath.startsWith('tasks') || accountPath.startsWith('routines')) return 'tasks';
  if (accountPath.startsWith('agent/')) return 'assistant';
  if (accountPath.startsWith('chat/')) return 'chat';
  if (accountPath.startsWith('webdav/')) return 'webdav';
  if (accountPath.startsWith('mail-translation/') || path.startsWith('/api/mail/')) return 'mail';
  if (accountPath.startsWith('integrations/vaultwarden')) return 'vault';
  if (accountPath.startsWith('integrations/') || path.startsWith('/api/integrations/'))
    return 'integrations';
  return 'account';
}

function operationValidator(id, suffix) {
  const stem = 'z' + id[0].toUpperCase() + id.slice(1) + suffix;
  // Component definitions and operation-specific names can collide (for
  // example, MailAttachmentQuery and the query validator MailAttachmentQuery2).
  // Only an operation declaration, not a component definition, is eligible.
  const candidates = [...declarations.keys()].filter(
    (name) =>
      (name === stem || new RegExp('^' + stem + '[2-9][0-9]*$').test(name)) &&
      !componentNames.has(name),
  );
  assert.equal(candidates.length, 1, id + ': missing/ambiguous generated ' + suffix + ' validator');
  return candidates[0];
}

function scalarType(schema) {
  if (schema.$ref) return scalarType(components[componentRefs(schema.$ref)]);
  const types = new Set();
  const visit = (type) => {
    if (type !== 'null') types.add(type);
  };
  const raw = schema.type;
  if (Array.isArray(raw)) raw.forEach(visit);
  else if (raw) visit(raw);
  else
    for (const child of schema.oneOf ?? schema.anyOf ?? []) {
      if (child.type === 'null') continue;
      visit(scalarType(child));
    }
  assert(
    types.size === 1 && ['string', 'integer', 'number', 'boolean'].includes([...types][0]),
    'Unsupported scalar URL parameter type: ' + JSON.stringify(schema),
  );
  return [...types][0];
}

function responseMetadata(id, status, response) {
  assert(
    /^(?:[1-5](?:[0-9]{2}|XX)|default)$/.test(status),
    id + ': invalid response status ' + status,
  );
  const content = response.content ?? {};
  const contentTypes = Object.keys(content);
  if (!contentTypes.length)
    return { transport: status.startsWith('3') ? 'redirect' : 'empty', contentTypes };
  const jsonType = contentTypes.find(
    (value) => value === 'application/json' || value.endsWith('+json'),
  );
  const sseType = contentTypes.find((value) => value === 'text/event-stream');
  if (jsonType || sseType) {
    assert.equal(
      contentTypes.length,
      1,
      id + ': mixed JSON/SSE response media require explicit support',
    );
    const media = jsonType ?? sseType;
    // All JSON responses (success and error) and SSE event bodies must have
    // a named schema, so the status selects the exact generated Zod component
    // rather than the operation-wide Hey API success union.
    const component = 'z' + componentRefs(content[media]?.schema?.$ref);
    const schema = declarations.has(component + 'Readable') ? component + 'Readable' : component;
    assert(declarations.has(schema), id + ': missing response validator ' + schema);
    return { transport: jsonType ? 'json' : 'sse', contentTypes, schema };
  }
  assert(
    contentTypes.every((media) =>
      ['application/octet-stream', 'application/pdf', 'image/webp', 'message/rfc822'].includes(media),
    ),
    id + ': unsupported response media ' + contentTypes.join(','),
  );
  return { transport: 'binary', contentTypes };
}

const seenOperations = new Set();
for (const [path, operations] of Object.entries(openapi.paths)) {
  for (const [method, operation] of Object.entries(operations)) {
    if (!['get', 'head', 'post', 'put', 'patch', 'delete', 'options', 'trace'].includes(method))
      continue;
    const id = operation.operationId;
    assert(id && !seenOperations.has(id), path + ': missing/duplicate operationId ' + id);
    seenOperations.add(id);
    const family = groupFor(path);
    const requestContent = operation.requestBody?.content ?? {};
    const bodyContentTypes = Object.keys(requestContent);
    const body = bodyContentTypes.includes('application/json')
      ? operationValidator(id, 'Body')
      : null;
    assert(
      bodyContentTypes.every((type) =>
        ['application/json', 'application/octet-stream'].includes(type),
      ),
      id + ': unsupported request type',
    );
    const parameters = [...(operations.parameters ?? []), ...(operation.parameters ?? [])];
    const paramGroup = (kind) =>
      Object.fromEntries(
        parameters.filter((p) => p.in === kind).map((p) => [p.name, scalarType(p.schema)]),
      );
    const queryTypes = paramGroup('query');
    const pathTypes = paramGroup('path');
    const query = Object.keys(queryTypes).length ? operationValidator(id, 'Query') : null;
    const pathSchema = Object.keys(pathTypes).length ? operationValidator(id, 'Path') : null;
    const responses = Object.fromEntries(
      Object.entries(operation.responses ?? {}).map(([status, response]) => [
        status,
        responseMetadata(id, status, response),
      ]),
    );
    assert(Object.keys(responses).length, id + ': missing responses');
    for (const schema of [
      body,
      query,
      pathSchema,
      ...Object.values(responses).map((r) => r.schema),
    ].filter(Boolean))
      mark(schema, family);
    if (!families.has(family)) families.set(family, []);
    families.get(family).push({
      id,
      method: method.toUpperCase(),
      routePath: path,
      body,
      bodyContentTypes,
      bodyRequired: operation.requestBody?.required === true,
      query,
      queryTypes,
      path: pathSchema,
      pathTypes,
      responses,
      parallelRead:
        (method === 'get' || method === 'head') &&
        !bodyContentTypes.length &&
        !query &&
        !pathSchema,
    });
  }
}

for (const id of ['mailAttachment', 'mailRawMessage'])
  mark(operationValidator(id, 'Query'), 'core');
for (const name of strictNames)
  assert(declarations.has(name), 'Missing generated closed-object schema: ' + name);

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
  return [...refs]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([family, bindings]) =>
        `import { ${bindings.sort().join(', ')} } from './${schemaPath(family)}';\n`,
    )
    .join('');
}

for (const family of ['core', 'common', ...families.keys()]) {
  const nodes = [...declarations]
    .filter(([name]) => bucket(name) === family)
    .map(([, entry]) => entry);
  if (!nodes.length) continue;
  outputs.set(
    schemaPath(family),
    generated +
      "import * as z from 'zod';\n" +
      imports(
        nodes.flatMap((entry) => [...entry.refs]),
        family,
      ) +
      '\n' +
      nodes.map((entry) => entry.text).join('\n\n') +
      '\n',
  );
}

const loader = [];
const operations = [];
const metadata = {};
for (const [family, rows] of [...families].sort(([a], [b]) => a.localeCompare(b))) {
  rows.sort((a, b) => a.id.localeCompare(b.id));
  const schemaNames = (row) =>
    [row.body, row.query, row.path, ...Object.values(row.responses).map((r) => r.schema)].filter(
      Boolean,
    );
  const entries = rows.map((row) => {
    const field = (name) => (row[name] ? name + ': ' + row[name] + ', ' : '');
    const responses = Object.entries(row.responses)
      .map(
        ([status, value]) =>
          JSON.stringify(status) +
          ': { transport: ' +
          JSON.stringify(value.transport) +
          ', contentTypes: ' +
          JSON.stringify(value.contentTypes) +
          (value.schema ? ', schema: ' + value.schema : '') +
          ' }',
      )
      .join(', ');
    return (
      '  ' +
      JSON.stringify(row.id) +
      ': { ' +
      field('body') +
      'bodyRequired: ' +
      row.bodyRequired +
      ', bodyContentTypes: ' +
      JSON.stringify(row.bodyContentTypes) +
      ', ' +
      field('query') +
      (row.query ? 'queryTypes: ' + JSON.stringify(row.queryTypes) + ', ' : '') +
      field('path') +
      (row.path ? 'pathTypes: ' + JSON.stringify(row.pathTypes) + ', ' : '') +
      'responses: { ' +
      responses +
      ' } },\n'
    );
  });
  outputs.set(
    registryPath(family),
    generated +
      imports(rows.flatMap(schemaNames)) +
      '\nexport default {\n' +
      entries.join('') +
      '} as const;\n',
  );
  loader.push(`  ${family}: () => import('./${registryPath(family)}'),\n`);
  operations.push(
    ...rows.map(({ id, parallelRead, responses }) => {
      const specific = Object.entries(responses)
        .filter(
          ([status, response]) =>
            !status.startsWith('2') && response.schema && response.schema !== 'zApiErrorResponse',
        )
        .map(([status]) => status);
      return `  ${JSON.stringify(id)}: ['${family}', ${parallelRead}, ${JSON.stringify(specific)}],\n`;
    }),
  );
  for (const row of rows) {
    const transport = row.bodyContentTypes.includes('application/octet-stream')
      ? 'upload'
      : (Object.entries(row.responses).find(([status]) => status.startsWith('2'))?.[1]?.transport ??
        'redirect');
    metadata[row.id] = {
      method: row.method,
      path: row.routePath,
      transport,
      bodyRequired: row.bodyRequired,
      bodyContentTypes: row.bodyContentTypes,
      ...(row.query ? { queryTypes: row.queryTypes } : {}),
      ...(row.path ? { pathTypes: row.pathTypes } : {}),
    };
  }
}
outputs.set(
  prefix + 'loader.gen.ts',
  generated +
    `type Schema = { safeParse: (value: unknown) => { success: boolean } };\n` +
    `type Transport = 'json' | 'sse' | 'binary' | 'empty' | 'redirect';\n` +
    `type Scalar = 'string' | 'integer' | 'number' | 'boolean';\n` +
    `export type OperationResponse = { transport: Transport; contentTypes: readonly string[]; schema?: Schema };\n` +
    `export type OperationSchemas = { body?: Schema; bodyRequired: boolean; bodyContentTypes: readonly string[]; query?: Schema; queryTypes?: Readonly<Record<string, Scalar>>; path?: Schema; pathTypes?: Readonly<Record<string, Scalar>>; responses: Readonly<Record<string, OperationResponse>> };\n` +
    `const load = {\n${loader.join('')}};\n` +
    `const groups: Record<string, readonly [keyof typeof load, boolean, readonly string[]]> = {\n${operations.sort().join('')}};\n` +
    `export function operationSchemaLoader(id: string) {\n` +
    `  const entry = Object.hasOwn(groups, id) ? groups[id] : undefined;\n` +
    `  if (!entry) return undefined;\n` +
    `  const [group, parallelRead, specificErrorStatuses] = entry;\n` +
    `  return { parallelRead, specificErrorStatuses, load: async (): Promise<OperationSchemas> => {\n` +
    `    const registry: Record<string, OperationSchemas> = (await load[group]()).default;\n` +
    `    if (!Object.hasOwn(registry, id)) throw new Error('Missing operation validator registry entry');\n    return registry[id];\n` +
    `  } };\n}\n`,
);

outputs.set(
  'api-operation-metadata.gen.mjs',
  generated +
    'export const apiOperationMetadata = ' +
    JSON.stringify(
      Object.fromEntries(Object.entries(metadata).sort(([a], [b]) => a.localeCompare(b))),
      null,
      2,
    ) +
    ';\n',
);
outputs.set(
  'api-operation-metadata.gen.d.mts',
  generated +
    `export type ApiOperationMetadata = { method: string; path: string; transport: 'json'|'sse'|'binary'|'upload'|'empty'|'redirect'; bodyRequired: boolean; bodyContentTypes: readonly string[]; queryTypes?: Readonly<Record<string,'string'|'integer'|'number'|'boolean'>>; pathTypes?: Readonly<Record<string,'string'|'integer'|'number'|'boolean'>> };\n` +
    'export declare const apiOperationMetadata: {\n' +
    Object.keys(metadata)
      .sort()
      .map((id) => `  readonly ${JSON.stringify(id)}: ApiOperationMetadata;\n`)
      .join('') +
    '};\n',
);
for (const [name, text] of outputs) {
  const destination = join(name.startsWith('api-operation-metadata.') ? metadataDir : dir, name);
  if (check)
    assert.equal(
      normalize(readFileSync(destination, 'utf8')),
      normalize(text),
      'Stale generated file: ' + name,
    );
  else writeFileSync(destination, text);
}
for (const name of readdirSync(dir)) {
  if (!name.startsWith(prefix) || !name.endsWith('.gen.ts') || outputs.has(name)) continue;
  if (check) throw new Error('Obsolete generated file: ' + name);
  unlinkSync(join(dir, name));
}
if (metadataDir !== dir) {
  // Remove the two obsolete files from their previous generated frontend path.
  for (const name of ['api-operation-metadata.gen.mjs', 'api-operation-metadata.gen.d.mts']) {
    const obsolete = join(dir, name);
    if (!existsSync(obsolete)) continue;
    if (check) throw new Error('Obsolete generated metadata: ' + name);
    assert(
      readFileSync(obsolete, 'utf8').startsWith(generated),
      'Refusing to delete non-generated metadata',
    );
    unlinkSync(obsolete);
  }
}
console.log(
  `Checked/generated ${operations.length} operation validators in ${families.size} lazy groups.`,
);
