import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { parse } from '@babel/parser';

const root = fileURLToPath(new URL('../', import.meta.url));
const frontendSrc = join(root, 'app/frontend/src');
const contractsDir = join(root, 'app/contracts');
const scriptsDir = join(root, 'scripts');

const json = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'));
const toPosix = (path) => path.replaceAll('\\', '/');
const relRoot = (file) => toPosix(relative(root, file));
const inside = (target, dir) =>
  target === dir || target.startsWith(dir + '/') || target.startsWith(dir + '\\');

const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
  );

const resolveImport = (target) =>
  [
    target,
    ...['.ts', '.tsx', '.js', '.jsx', '.mjs', '.d.ts', '.d.mts', '.css', '.json'].map(
      (ext) => target + ext,
    ),
    join(target, 'index.ts'),
    join(target, 'index.tsx'),
    join(target, 'index.js'),
    join(target, 'index.jsx'),
    join(target, 'index.mjs'),
  ].find((candidate) => existsSync(candidate) && statSync(candidate).isFile());

function collectSpecifiers(file) {
  const text = readFileSync(file, 'utf8');
  if (file.endsWith('.css')) {
    return {
      imports: [...text.matchAll(/@import\s+['"]([^'"]+)['"]/g)].map((match) => match[1]),
      urls: [],
      nativeControls: [],
    };
  }
  const ast = parse(text, { sourceType: 'module', plugins: ['jsx', 'typescript'] });
  const imports = [];
  const urls = [];
  const nativeControls = [];
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (
      (node.type === 'ImportDeclaration' ||
        node.type === 'ExportNamedDeclaration' ||
        node.type === 'ExportAllDeclaration') &&
      node.source?.type === 'StringLiteral'
    ) {
      imports.push(node.source.value);
    } else if (
      node.type === 'CallExpression' &&
      node.callee?.type === 'Import' &&
      node.arguments[0]?.type === 'StringLiteral'
    ) {
      imports.push(node.arguments[0].value);
    } else if (
      node.type === 'NewExpression' &&
      node.callee?.type === 'Identifier' &&
      node.callee.name === 'URL' &&
      node.arguments[0]?.type === 'StringLiteral' &&
      node.arguments[1]?.type === 'MemberExpression' &&
      node.arguments[1].object?.type === 'MetaProperty'
    ) {
      urls.push(node.arguments[0].value);
    }
    if (node.type === 'JSXOpeningElement' && node.name.type === 'JSXIdentifier') {
      if (node.name.name === 'select') {
        nativeControls.push({ line: node.loc.start.line, replacement: 'Select or Combobox' });
      }
      if (node.name.name === 'input' && node.attributes.some(isDateInputType)) {
        nativeControls.push({ line: node.loc.start.line, replacement: 'WorkspaceDatePicker' });
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') visit(value);
    }
  }
  visit(ast.program);
  return { imports, urls, nativeControls };
}

function isDateInputType(attribute) {
  if (attribute.type !== 'JSXAttribute' || attribute.name.name !== 'type') return false;
  const value = attribute.value?.type === 'JSXExpressionContainer'
    ? attribute.value.expression
    : attribute.value;
  if (value?.type === 'StringLiteral') return value.value.toLowerCase() === 'date';
  return value?.type === 'TemplateLiteral' && value.expressions.length === 0 &&
    value.quasis[0].value.cooked?.toLowerCase() === 'date';
}

assert.deepEqual(json('package.json').workspaces, ['app/frontend']);
assert(!existsSync(join(root, 'src')), 'Old root src/ must not remain as a second source tree');
assert(!existsSync(join(root, 'pnpm-lock.yaml')), 'Use the single npm lockfile');
assert(existsSync(join(root, 'package-lock.json')));
assert(!existsSync(join(root, 'app/backend/legacy-node')), 'The application backend is Rust-only');

for (const dir of [
  'app',
  'pages',
  'features',
  'components/ui',
  'components/common',
  'config',
  'hooks',
  'lib',
  'services',
  'assets/fonts',
  'styles',
]) {
  assert(existsSync(join(frontendSrc, dir)), 'Missing frontend layer: ' + dir);
}
for (const dir of [
  'app/backend/config',
  'app/backend/tests',
  'app/backend/migrations',
  'app/contracts/http',
  'app/contracts/mail',
  'app/contracts/navigation',
  'app/backend/crates/getrich-core/src',
  'app/backend/crates/getrich-db/src',
  'app/backend/crates/getrich-infra/src',
  'app/backend/crates/getrich-integrations/src',
  'app/backend/crates/getrich-server/src',
  'docs',
]) {
  assert(existsSync(join(root, dir)), 'Missing project layer: ' + dir);
}
const registry = json('app/frontend/components.json');
assert.equal(registry.tailwind.css, 'src/styles/theme.css');
assert.equal(
  registry.registries['@reui'].url,
  'https://registry.collectui.pro/api/r/reui/default/{name}.json',
);
assert.equal(registry.registries['@reui'].headers.Authorization, 'Bearer ${REUI_LICENSE_KEY}');
assert.deepEqual(json('app/frontend/jsconfig.json').compilerOptions.paths['@/*'], ['./src/*']);
assert.match(readFileSync(join(root, 'app/frontend/.env.example'), 'utf8'), /^REUI_LICENSE_KEY=$/m);
assert.match(readFileSync(join(root, '.gitignore'), 'utf8'), /^\.env\.local$/m);

const runtimeEntries = new Set([
  'preview.mjs',
  'scripts/desktop-dev.mjs',
]);
const toolingScripts = new Set([
  'scripts/admin-password-verifier.mjs',
  'scripts/check-admin-image.mjs',
  'scripts/check-https-image.mjs',
  'scripts/check-mail-container-recovery.mjs',
  'scripts/check-api-contracts.mjs',
  'scripts/check-architecture.mjs',
  'scripts/check-release-compose.mjs',
  'scripts/check-production-compose-image.mjs',
  'scripts/check-production-deploy.mjs',
  'scripts/check-release-image.mjs',
  'scripts/check-tokens.mjs',
  'scripts/create-web-push-vapid.mjs',
  'scripts/setup-pstack.mjs',
]);

for (const entry of readdirSync(scriptsDir, { withFileTypes: true })) {
  if (!entry.isFile() || !/\.(?:m?js)$/.test(entry.name)) continue;
  const scriptPath = 'scripts/' + entry.name;
  assert(
    runtimeEntries.has(scriptPath) || toolingScripts.has(scriptPath),
    `${scriptPath}: classify top-level script as runtime entry or tooling script`,
  );
}

let count = 0;

const sharedUiForPrimitive = new Map([
  ['dialog', 'Dialog or Sheet'],
  ['alert-dialog', 'AlertDialog'],
  ['tabs', 'WorkspaceTabs or SegmentedControl'],
  ['select', 'Select'],
  ['combobox', 'Combobox'],
  ['menu', 'DropdownMenu with WorkspaceMenu'],
  ['dropdown-menu', 'DropdownMenu with WorkspaceMenu'],
  ['context-menu', 'ContextMenu with WorkspaceMenu'],
]);

// 1. Frontend boundaries
for (const file of walk(frontendSrc).filter((item) => /\.(?:m?jsx?|tsx?|css)$/.test(item))) {
  const name = toPosix(relative(frontendSrc, file));
  const { imports, nativeControls } = collectSpecifiers(file);
  const isBusinessUi = /^(app|pages|features)\//.test(name);
  if (name !== 'components/ui/spinner.jsx' && /\.(?:tsx|jsx)$/.test(name)) {
    assert(!/\banimate-spin\b|\bLoader(?:2|Circle)(?:Icon)?\b/.test(readFileSync(file, 'utf8')),
      `${relRoot(file)}: use the shared Spinner for indeterminate loading`);
  }
  if (isBusinessUi) {
    for (const { line, replacement } of nativeControls) {
      assert.fail(`${relRoot(file)}:${line}: use ${replacement} from the shared components`);
    }
  }
  for (const specifier of imports) {
    const spec = specifier.split('?')[0];
    if (isBusinessUi) {
      assert(spec !== '@base-ui/react', `${relRoot(file)}: use shared components or a specific Base UI subpath`);
      const primitive = spec.match(/^(?:@base-ui\/react\/|@radix-ui\/react-)([^/]+)(?:\/|$)/)?.[1];
      const replacement = sharedUiForPrimitive.get(primitive);
      assert(!replacement, `${relRoot(file)}: use ${replacement} instead of importing ${spec}`);
    }
    if (!spec.startsWith('@/') && !spec.startsWith('.')) continue;
    const target = spec.startsWith('@/')
      ? join(frontendSrc, spec.slice(2))
      : resolve(dirname(file), spec);
    const found = resolveImport(target);
    assert(found, `app/frontend/src/${name}: unresolved import ${specifier}`);

    if (!inside(found, frontendSrc)) {
      assert(
        inside(found, contractsDir),
        `app/frontend/src/${name}: frontend imports outside app/frontend/src and contracts (${relRoot(found)})`,
      );
      if (inside(found, join(contractsDir, 'http'))) {
        assert.equal(
          name,
          'services/http-client.ts',
          `app/frontend/src/${name}: only services/http-client.ts may import app/contracts/http (${relRoot(found)})`,
        );
      }
      count++;
      continue;
    }

    const destination = toPosix(relative(frontendSrc, found));
    if (name.startsWith('components/')) {
      assert(
        !/^(app|pages|features|services)\//.test(destination),
        `app/frontend/src/${name}: component depends on upper/service layer ${destination}`,
      );
    }
    if (/^components\/(ui|reui)\//.test(name)) {
      assert(
        !/^components\/(blocks|common|editor)\//.test(destination),
        `app/frontend/src/${name}: base UI primitive depends on composite component ${destination}`,
      );
    }
    if (name.startsWith('features/')) {
      assert(
        !/^(app|pages)\//.test(destination),
        `app/frontend/src/${name}: feature depends on upper layer ${destination}`,
      );
    }
    if (name.startsWith('features/') && destination.startsWith('features/')) {
      assert.equal(
        name.split('/')[1],
        destination.split('/')[1],
        `app/frontend/src/${name}: move shared behavior out of other feature ${destination}`,
      );
    }
    if (/^(services|hooks|lib|config)\//.test(name)) {
      assert(
        !/^(app|pages|features|components)\//.test(destination),
        `app/frontend/src/${name}: non-UI layer depends on UI ${destination}`,
      );
    }
    if (/^(lib|config)\//.test(name)) {
      assert(
        !/^(services|hooks)\//.test(destination),
        `app/frontend/src/${name}: foundation layer depends on stateful layer ${destination}`,
      );
    }
    count++;
  }
}

// 2. Shared contracts boundaries
for (const file of walk(contractsDir).filter((item) => /\.(?:m?js)$/.test(item))) {
  const label = relRoot(file);
  const { imports, urls } = collectSpecifiers(file);
  for (const specifier of imports) {
    assert(
      !specifier.startsWith('@/'),
      `${label}: shared contract must not use frontend alias ${specifier}`,
    );
    const spec = specifier.split('?')[0];
    if (!spec.startsWith('.')) continue;
    const found = resolveImport(resolve(dirname(file), spec));
    assert(found, `${label}: unresolved import ${specifier}`);
    assert(
      inside(found, contractsDir),
      `${label}: shared contract depends outside app/contracts/ (${relRoot(found)})`,
    );
    count++;
  }
  for (const urlPath of urls) {
    if (!urlPath.startsWith('.')) continue;
    const target = resolve(dirname(file), urlPath);
    assert(
      inside(target, contractsDir),
      `${label}: shared contract URL escapes app/contracts/ (${urlPath})`,
    );
  }
}

// 3. Runtime entry scripts vs engineering tooling/test scripts
for (const entry of runtimeEntries) {
  const file = join(root, entry);
  assert(existsSync(file), `Missing runtime entry: ${entry}`);
  const { imports, urls } = collectSpecifiers(file);
  for (const specifier of imports) {
    assert(
      !specifier.startsWith('@/'),
      `${entry}: runtime entry must not use frontend alias ${specifier}`,
    );
    const spec = specifier.split('?')[0];
    if (!spec.startsWith('.')) continue;
    const found = resolveImport(resolve(dirname(file), spec));
    assert(found, `${entry}: unresolved import ${specifier}`);
    const targetRel = relRoot(found);
    assert(
      runtimeEntries.has(targetRel) || inside(found, contractsDir),
      `${entry}: runtime entry depends on non-runtime or frontend module (${targetRel})`,
    );
    count++;
  }
  for (const urlPath of urls) {
    if (!urlPath.startsWith('.')) continue;
    const target = resolve(dirname(file), urlPath);
    assert(
      !inside(target, frontendSrc),
      `${entry}: runtime entry must not reference app/frontend/src via URL (${urlPath})`,
    );
  }
}

const nonRuntimeFiles = [
  ...[...toolingScripts].map((entry) => join(root, entry)),
  ...['tests', 'browser']
    .map((sub) => join(scriptsDir, sub))
    .filter((dir) => existsSync(dir))
    .flatMap((dir) => walk(dir).filter((item) => /\.(?:m?js)$/.test(item))),
];

for (const file of nonRuntimeFiles) {
  const label = relRoot(file);
  const { imports } = collectSpecifiers(file);
  for (const specifier of imports) {
    const spec = specifier.split('?')[0];
    if (!spec.startsWith('.')) continue;
    const found = resolveImport(resolve(dirname(file), spec));
    assert(found, `${label}: unresolved import ${specifier}`);
    count++;
  }
}

// 4. Rust crate dependency direction & forbidden premature infrastructure
const crateManifests = {
  core: readFileSync(join(root, 'app/backend/crates/getrich-core/Cargo.toml'), 'utf8'),
  db: readFileSync(join(root, 'app/backend/crates/getrich-db/Cargo.toml'), 'utf8'),
  infra: readFileSync(join(root, 'app/backend/crates/getrich-infra/Cargo.toml'), 'utf8'),
  agent: readFileSync(join(root, 'app/backend/crates/getrich-agent/Cargo.toml'), 'utf8'),
  integrations: readFileSync(join(root, 'app/backend/crates/getrich-integrations/Cargo.toml'), 'utf8'),
  server: readFileSync(join(root, 'app/backend/crates/getrich-server/Cargo.toml'), 'utf8'),
};
for (const forbidden of ['getrich-db', 'getrich-infra', 'getrich-integrations', 'getrich-server', 'sqlx', 'axum', 'reqwest', 'redis']) {
  assert(!new RegExp(`^${forbidden}\\s*=`, 'm').test(crateManifests.core), `getrich-core must not depend on ${forbidden}`);
}
for (const forbidden of ['getrich-infra', 'getrich-integrations', 'getrich-server', 'redis']) {
  assert(!new RegExp(`^${forbidden}\\s*=`, 'm').test(crateManifests.db), `getrich-db must not depend on ${forbidden}`);
}
for (const forbidden of ['getrich-db', 'getrich-integrations', 'getrich-server', 'sqlx', 'axum', 'reqwest']) {
  assert(!new RegExp(`^${forbidden}\\s*=`, 'm').test(crateManifests.infra), `getrich-infra must not depend on ${forbidden}`);
}
for (const forbidden of ['getrich-server', 'redis']) {
  assert(!new RegExp(`^${forbidden}\\s*=`, 'm').test(crateManifests.integrations), `getrich-integrations must not depend on ${forbidden}`);
}
for (const forbidden of ['getrich-db', 'getrich-integrations', 'getrich-server', 'sqlx', 'axum', 'reqwest', 'redis']) {
  assert(!new RegExp(`^${forbidden}\\s*=`, 'm').test(crateManifests.agent), `getrich-agent must not depend on ${forbidden}`);
}
assert(!/^redis\s*=/m.test(crateManifests.server), 'getrich-server must access Redis through getrich-infra, not direct redis dependency');

const rootCargo = readFileSync(join(root, 'Cargo.toml'), 'utf8');
const frontendPkgText = readFileSync(join(root, 'app/frontend/package.json'), 'utf8');
const rootPkgText = readFileSync(join(root, 'package.json'), 'utf8');
for (const bannedInfra of ['rdkafka', 'lapin', 'meilisearch', 'elasticsearch', 'opensearch']) {
  const re = new RegExp(`["']?${bannedInfra}["']?\\s*[:=]`, 'i');
  assert(!re.test(rootCargo) && !re.test(frontendPkgText) && !re.test(rootPkgText), `Premature infrastructure dependency forbidden: ${bannedInfra}`);
}
for (const bannedJsRedis of ['redis', 'ioredis']) {
  const re = new RegExp(`["']${bannedJsRedis}["']\\s*:`, 'i');
  assert(!re.test(frontendPkgText) && !re.test(rootPkgText), `Frontend/JS must not depend on ${bannedJsRedis}`);
}

// 5. Production modular monolith Compose boundary & frontend VITE_ secret guard
const composeExample = readFileSync(join(root, 'docker-compose.example.yml'), 'utf8');
const serviceBlock = composeExample.split('\nservices:')[1]?.split(/\n[a-z]/)[0] ?? '';
const composeServices = [...serviceBlock.matchAll(/^  ([a-z0-9_-]+):/gm)].map((m) => m[1]);
assert.deepEqual(composeServices.sort(), ['app', 'migrate', 'postgres', 'redis', 'vaultwarden'], 'Production compose permits only core services plus optional vault');
const vaultService = serviceBlock.slice(serviceBlock.indexOf('  vaultwarden:'));
assert.match(vaultService, /profiles:\s*\n\s*- vault\b/, 'Vaultwarden must be profile-gated');
assert(!/depends_on:|env_file:|\bdatabase\b/.test(vaultService), 'Vaultwarden must remain independent of core services and secrets');
assert.match(vaultService, /image: getrich-vault:1\.38\.0\b/);
assert.match(vaultService, /pull_policy: never\b/);

for (const file of walk(frontendSrc).filter((item) => /\.(?:ts|tsx|js|jsx)$/.test(item))) {
  const rel = relRoot(file);
  const text = readFileSync(file, 'utf8');
  assert(!/VITE_[A-Z0-9_]*(?:SECRET|PASSWORD|PRIVATE|API_KEY|VERIFIER|TOKEN)\b/.test(text), `${rel}: VITE_ must never expose secrets`);
  if (rel !== 'app/frontend/src/lib/query-client.ts') {
    assert(!/\bnew\s+QueryClient\s*\(/.test(text), `${rel}: only app/frontend/src/lib/query-client.ts may instantiate QueryClient`);
  }
  if (!rel.startsWith('app/frontend/src/lib/platform/')) {
    assert(
      !/@tauri-apps\/|__TAURI_INTERNALS__/.test(text),
      `${rel}: desktop Tauri APIs must be isolated inside app/frontend/src/lib/platform/`,
    );
  }
  if (rel !== 'app/frontend/src/lib/query-client.ts') {
    assert(
      !/['"`]fcj-cache:|['"`]fcj-social-inbox-config|['"`]fcj-integration-statuses|['"`]fcj-mail-accounts|['"`]fcj-mail-connection/.test(
        text,
      ),
      `${rel}: persistent cache keys must only be managed via PERSISTENT_CACHE_POLICIES in app/frontend/src/lib/query-client.ts`,
    );
  }
}

// 5b. Validate persistent cache policy registry (explicit scope, clocks, and zero sensitive fields)
const queryClientText = readFileSync(join(root, 'app/frontend/src/lib/query-client.ts'), 'utf8');
assert(queryClientText.includes('export const PERSISTENT_CACHE_POLICIES'), 'Missing PERSISTENT_CACHE_POLICIES registry');
const policiesBlockMatch = queryClientText.match(/export const PERSISTENT_CACHE_POLICIES\s*=\s*\{([\s\S]*?)\}\s*as const/);
assert(policiesBlockMatch, 'Could not parse PERSISTENT_CACHE_POLICIES block');
for (const forbiddenField of ['apiKey', 'webhookSecret', 'password', 'secret', 'authorization', 'cookie', 'accessToken', 'refreshToken']) {
  assert(
    !new RegExp(`['"]${forbiddenField}['"]`, 'i').test(policiesBlockMatch[1]),
    `PERSISTENT_CACHE_POLICIES must never allow sensitive field "${forbiddenField}"`,
  );
}

// 5c. Enforce unified notification entry (no direct 'sonner' imports outside notifications/ and ui/sonner.jsx)
for (const file of walk(frontendSrc)) {
  if (!/\.(jsx?|tsx?)$/.test(file)) continue;
  const rel = relRoot(file);
  if (
    rel === 'app/frontend/src/components/ui/sonner.jsx' ||
    rel === 'app/frontend/src/services/tasks.ts' ||
    rel.startsWith('app/frontend/src/components/common/notifications/')
  ) {
    continue;
  }
  const { imports } = collectSpecifiers(file);
  assert(
    !imports.includes('sonner'),
    `${rel}: import notify from '@/components/common/notifications' instead of 'sonner' directly`,
  );
}

// 6. Desktop client architecture boundaries & unified VERSION check
assert(!existsSync(join(root, 'app/updates')), 'Desktop updater belongs under app/desktop/updates, not app/updates');
for (const dir of ['app/desktop/core', 'app/desktop/updates', 'app/desktop/windows/src-tauri', 'app/frontend/src/lib/platform']) {
  assert(existsSync(join(root, dir)), `Missing desktop layer: ${dir}`);
}
const desktopCoreCargo = readFileSync(join(root, 'app/desktop/core/Cargo.toml'), 'utf8');
for (const forbidden of ['sqlx', 'getrich-db', 'getrich-server', 'electron']) {
  assert(!new RegExp(`^${forbidden}\\s*=`, 'm').test(desktopCoreCargo), `getrich-desktop-core must not depend on ${forbidden}`);
}
const rootVersion = readFileSync(join(root, 'VERSION'), 'utf8').trim();
assert.equal(json('package.json').version, rootVersion, 'package.json version must match VERSION');
assert.equal(json('app/frontend/package.json').version, rootVersion, 'app/frontend/package.json version must match VERSION');
assert.equal(
  json('app/desktop/windows/src-tauri/tauri.conf.json').version,
  rootVersion,
  'tauri.conf.json version must match VERSION',
);

// 7. Nylas removal anti-regression guard (only legacy read-only migration / blocking / 404-rejection guards allowlisted)
const nylasAllowed = new Set([
  'app/backend/crates/getrich-db/tests/background_jobs.rs',
  'app/backend/crates/getrich-server/src/gmail_send.rs',
  'app/backend/crates/getrich-server/tests/contracts_and_protocol.rs',
  'app/backend/crates/getrich-server/tests/gmail_e2e_postgres.rs',
  'scripts/check-admin-image.mjs',
  'scripts/check-release-image.mjs',
  'scripts/check-architecture.mjs',
  'scripts/check-production-compose-image.mjs',
  'scripts/check-https-image.mjs',
  'scripts/check-production-deploy.mjs',
  'scripts/check-release-compose.mjs',
  'scripts/tests/production-deploy-preflight.test.mjs',
]);
for (const dir of ['app/backend/crates', 'app/frontend/src', 'app/desktop', 'app/contracts', '.github', 'config', '.agents', 'scripts']) {
  const fullDir = join(root, dir);
  if (!existsSync(fullDir)) continue;
  for (const file of walk(fullDir)) {
    if (!/\.(rs|ts|tsx|js|jsx|mjs|json|yml|yaml|md|env|example)$/.test(file)) continue;
    const rel = relRoot(file);
    if (rel.includes('/target/') || nylasAllowed.has(rel)) continue;
    const text = readFileSync(file, 'utf8');
    // The CRM permission regression seeds one historical connector row to
    // prove it is excluded from Gmail-only projections. Allow only that
    // exact test fixture, not additional references or runtime code.
    const checkedText = rel === 'app/backend/crates/getrich-server/tests/crm_postgres.rs'
      ? text.replace('("legacy-match", "nylas", "workspace", false, true),', '')
      : text;
    assert(
      !/nylas/i.test(checkedText),
      `${rel}: unexpected Nylas reference after Gmail migration cleanup`,
    );
  }
}

console.log(
  `Architecture: workspace, app/frontend/backend/contracts/runtime boundaries, registry and ${count} local imports verified.`,
);
