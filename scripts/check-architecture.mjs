import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../', import.meta.url));
const src = join(root, 'frontend/src');
const json = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'));
const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  );
const resolveImport = (path) =>
  [
    path,
    ...['.js', '.jsx', '.css', '.json'].map((ext) => path + ext),
    join(path, 'index.js'),
    join(path, 'index.jsx'),
  ].find((candidate) => existsSync(candidate) && statSync(candidate).isFile());

assert.deepEqual(json('package.json').workspaces, ['frontend']);
assert(!existsSync(join(root, 'src')), 'Old root src/ must not remain as a second source tree');
assert(!existsSync(join(root, 'pnpm-lock.yaml')), 'Use the single npm lockfile');
assert(existsSync(join(root, 'package-lock.json')));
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
  assert(existsSync(join(src, dir)), 'Missing frontend layer: ' + dir);
}
for (const dir of [
  'backend/src/modules',
  'backend/src/core',
  'backend/src/config',
  'backend/src/integrations',
  'backend/tests',
  'backend/migrations',
  'contracts',
  'docs',
]) {
  assert(existsSync(join(root, dir)), 'Missing project layer: ' + dir);
}
assert(
  !existsSync(join(root, 'backend/package.json')),
  'Backend is reserved, not an implemented runtime',
);
const registry = json('frontend/components.json');
assert.equal(registry.tailwind.css, 'src/styles/theme.css');
assert.equal(
  registry.registries['@reui'].url,
  'https://registry.collectui.pro/api/r/reui/default/{name}.json',
);
assert.equal(registry.registries['@reui'].headers.Authorization, 'Bearer ${REUI_LICENSE_KEY}');
assert.deepEqual(json('frontend/jsconfig.json').compilerOptions.paths['@/*'], ['./src/*']);
assert.match(readFileSync(join(root, 'frontend/.env.example'), 'utf8'), /^REUI_LICENSE_KEY=$/m);
assert.match(readFileSync(join(root, '.gitignore'), 'utf8'), /^\.env\.local$/m);

let count = 0;
for (const file of walk(src).filter((file) => /\.(jsx?|css)$/.test(file))) {
  const name = relative(src, file).replaceAll('\\', '/');
  const text = readFileSync(file, 'utf8');
  for (const [, specifier] of text.matchAll(/(?:\bfrom\s*|^\s*import\s*|\bimport\(\s*)['"]([^'"]+)['"]/gm)) {
    const spec = specifier.split('?')[0];
    if (!spec.startsWith('@/') && !spec.startsWith('.')) continue;
    const target = spec.startsWith('@/') ? join(src, spec.slice(2)) : resolve(dirname(file), spec);
    const found = resolveImport(target);
    assert(found, `${name}: unresolved import ${specifier}`);
    if (name === 'services/http-client.js' && found === join(root, 'contracts/http/routes.mjs')) {
      count++;
      continue;
    }
    assert(found.startsWith(src + '/'), `${name}: frontend imports outside its source tree`);
    const destination = relative(src, found).replaceAll('\\', '/');
    if (name.startsWith('components/'))
      assert(
        !/^(app|pages|features)\//.test(destination),
        `${name}: component depends on upper layer ${destination}`,
      );
    if (name.startsWith('features/'))
      assert(
        !/^(app|pages)\//.test(destination),
        `${name}: feature depends on upper layer ${destination}`,
      );
    if (name.startsWith('features/') && destination.startsWith('features/'))
      assert.equal(name.split('/')[1], destination.split('/')[1],
        `${name}: move shared behavior out of other feature ${destination}`);
    if (name.startsWith('services/'))
      assert(
        !/^(app|pages|features|components)\//.test(destination),
        `${name}: data layer depends on UI ${destination}`,
      );
    count++;
  }
}
console.log(
  `Architecture: workspace, layer boundaries, registry and ${count} local imports verified.`,
);
