import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path) => readFileSync(path, 'utf8');
const noticeDir = join(root, 'docs/notices');
const licenseName = /^(licen[cs]e|copying|notice|copyright|unlicense)([-._]|$)/i;

function addText(parts, title, file) {
  const text = read(file);
  assert.ok(text.trim(), 'Empty license: ' + title);
  parts.push('\n===== ' + title + ' =====\n' + text.trimEnd() + '\n');
}

function packageLicensePaths(path) {
  const paths = [];
  for (const name of readdirSync(path)
    .filter((n) => licenseName.test(n))
    .sort()) {
    const file = join(path, name);
    if (statSync(file).isFile()) paths.push(file);
    if (statSync(file).isDirectory()) {
      for (const entry of readdirSync(file).sort()) {
        const child = join(file, entry);
        if (statSync(child).isFile()) paths.push(child);
      }
    }
  }
  return paths;
}

function npmClientLicenses(parts) {
  const lock = JSON.parse(read(join(root, 'package-lock.json'))).packages;
  const visited = new Set();
  function dependencyKey(from, name) {
    let dir = from;
    while (true) {
      const candidate = posix.join(dir, 'node_modules', name);
      if (lock[candidate] && existsSync(join(root, candidate, 'package.json'))) return candidate;
      if (!dir) return null;
      const parent = posix.dirname(dir);
      dir = parent === '.' ? '' : parent;
    }
  }
  function visit(key) {
    if (visited.has(key)) return;
    visited.add(key);
    const meta = lock[key];
    assert.ok(meta, 'Missing lock entry: ' + key);
    const pkgPath = join(root, key);
    const pkg = JSON.parse(read(join(pkgPath, 'package.json')));
    if (key !== 'app/frontend') {
      const label =
        pkg.name + '@' + pkg.version + ' [' + (meta.license ?? pkg.license ?? 'unknown') + ']';
      assert.ok(meta.license || pkg.license, 'Unknown npm license: ' + label);
      let paths = packageLicensePaths(pkgPath);
      if (!paths.length) {
        // Some packages retain the complete license in README rather than a
        // separate LICENSE file. Do not use a bare SPDX field as the notice.
        const readme = readdirSync(pkgPath).find((n) => /^readme(?:\.|$)/i.test(n));
        if (
          readme &&
          /permission is hereby granted|Mozilla Public License Version 2\.0|Apache License\s+Version 2\.0/i.test(
            read(join(pkgPath, readme)),
          )
        )
          paths = [join(pkgPath, readme)];
      }
      assert.ok(paths.length, 'Missing client npm license text: ' + label);
      paths.forEach((path) => addText(parts, 'npm ' + label + ' / ' + basename(path), path));
    }
    const children = { ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies };
    for (const name of Object.keys(children).sort()) {
      const child = dependencyKey(key, name);
      const optional =
        Object.hasOwn(pkg.optionalDependencies ?? {}, name) ||
        pkg.peerDependenciesMeta?.[name]?.optional ||
        (Object.hasOwn(pkg.peerDependencies ?? {}, name) &&
          !Object.hasOwn(pkg.dependencies ?? {}, name));
      if (!child) {
        assert.ok(optional, 'Missing client npm dependency: ' + name + ' from ' + pkg.name);
        continue;
      }
      visit(child);
    }
  }
  visit('app/frontend');
}

function desktopLicenses(parts) {
  const metadata = JSON.parse(
    execFileSync(
      'cargo',
      [
        'metadata',
        '--locked',
        '--filter-platform',
        'x86_64-pc-windows-msvc',
        '--format-version',
        '1',
      ],
      { cwd: root, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 },
    ),
  );
  const packages = new Map(metadata.packages.map((p) => [p.id, p]));
  const nodes = new Map(metadata.resolve.nodes.map((p) => [p.id, p]));
  const entry = metadata.packages.find((p) => p.name === 'getrich-desktop-windows');
  assert.ok(entry, 'Desktop package not found');
  const visited = new Set();
  const queue = [entry.id];
  while (queue.length) {
    const id = queue.pop();
    if (visited.has(id)) continue;
    visited.add(id);
    const node = nodes.get(id);
    for (const dep of node.deps)
      if (dep.dep_kinds.some((k) => k.kind === null)) queue.push(dep.pkg);
  }
  for (const pkg of [...visited]
    .map((id) => packages.get(id))
    .filter((p) => p.source)
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))) {
    assert.ok(
      pkg.license || pkg.license_file,
      'Unknown Rust license: ' + pkg.name + '@' + pkg.version,
    );
    const path = dirname(pkg.manifest_path);
    let files = packageLicensePaths(path);
    if (pkg.license_file) {
      const extra = resolve(path, pkg.license_file);
      if (existsSync(extra) && !files.includes(extra)) files.push(extra);
    }
    if (!files.length) {
      const supplemental = join(
        noticeDir,
        'desktop-dependencies',
        pkg.name + '-' + pkg.version + '.txt',
      );
      if (existsSync(supplemental)) files = [supplemental];
    }
    assert.ok(files.length, 'Missing desktop crate license: ' + pkg.name + '@' + pkg.version);
    files.forEach((file) =>
      addText(
        parts,
        'Rust ' +
          pkg.name +
          '@' +
          pkg.version +
          ' [' +
          (pkg.license ?? 'see license file') +
          '] / ' +
          basename(file),
        file,
      ),
    );
  }
}

export function prepareClientNotices(
  dist,
  {
    commit,
    desktop = false,
    requireCommit = Boolean(process.env.CI || process.env.GITHUB_ACTIONS),
  } = {},
) {
  assert.ok(existsSync(join(dist, 'assets')), 'Expected built frontend assets');
  let sha = commit || process.env.GETRICH_SOURCE_COMMIT || process.env.GITHUB_SHA || '';
  if (!sha) {
    try {
      sha = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {}
  }
  if (sha) assert.match(sha, /^[a-f0-9]{40}$/, 'Invalid source commit');
  if (requireCommit) assert.ok(sha, 'Release source commit is required');
  if (process.env.GITHUB_SHA && sha)
    assert.equal(sha, process.env.GITHUB_SHA, 'Source commit must match CI build commit');
  if (requireCommit && existsSync(join(root, '.git'))) {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    assert.equal(sha, head, 'Source commit must match checkout');
  }
  const version = read(join(root, 'app/frontend/package.json'));
  const versionNumber = JSON.parse(version).version;
  const licenses = join(dist, 'licenses');
  mkdirSync(licenses, { recursive: true });
  const sourceNotice = read(join(noticeDir, 'GETRICH-CLIENT-SOURCE.md'));
  const identity = sha
    ? 'GetRich client ' +
      versionNumber +
      '\nSource identity: ' +
      sha +
      '\nExact source: https://github.com/KevinLaucn/GetRich/tree/' +
      sha +
      '\nSource archive: https://github.com/KevinLaucn/GetRich/archive/' +
      sha +
      '.tar.gz\n'
    : 'GetRich client ' +
      versionNumber +
      '\nUnpublished local build; no public source identity supplied. Do not distribute this artifact.\n';
  const disclaimer = requireCommit
    ? 'This is the source identity of the release build.\n'
    : 'Local build notice: source may include uncommitted changes; this is not a release attestation.\n';
  const source =
    identity +
    disclaimer +
    '\n' +
    (sha ? sourceNotice.replaceAll('<BUILD_SHA>', sha) : sourceNotice);
  writeFileSync(join(licenses, 'GETRICH-CLIENT-SOURCE.txt'), source);
  const parts = [];
  addText(parts, 'GetRich client license scope', join(root, 'LICENSE.md'));
  for (const file of [
    'GPL-3.0.txt',
    'BRICKLANE-LICENSE.txt',
    'REUI-MIT-LICENSE.txt',
    'INTER-OFL-LICENSE.txt',
    'FONT-AWESOME-FREE-LICENSE.txt',
    'BRICKLANE-THIRD-PARTY.md',
    'VAULTWARDEN-AGPL-3.0.txt',
  ])
    addText(parts, file, join(noticeDir, file));
  addText(parts, 'Brand provenance', join(root, 'docs/brands.md'));
  addText(
    parts,
    'Shipping geography source and license',
    join(root, 'app/frontend/src/assets/shipping-geography/NOTICE.md'),
  );
  addText(
    parts,
    'Shipping geography ODbL notice',
    join(root, 'app/frontend/src/assets/shipping-geography/LICENSE.txt'),
  );
  npmClientLicenses(parts);
  if (desktop) desktopLicenses(parts);
  writeFileSync(join(licenses, 'LICENSES.txt'), parts.join('\n'));
  console.log('Client license and corresponding source notices prepared.');
  return {
    source: join(licenses, 'GETRICH-CLIENT-SOURCE.txt'),
    licenses: join(licenses, 'LICENSES.txt'),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const dist = args.shift() ?? join(root, 'dist');
  let commit,
    desktop = false;
  while (args.length) {
    const arg = args.shift();
    if (arg === '--commit') {
      commit = args.shift();
      assert.ok(commit, 'Missing --commit value');
    } else if (arg === '--desktop') desktop = true;
    else throw Error('Unknown client notice argument: ' + arg);
  }
  prepareClientNotices(resolve(dist), { commit, desktop });
}
