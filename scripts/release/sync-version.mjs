import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const semverRe = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;

const nextVersion = (process.argv[2] ?? readFileSync(join(root, 'VERSION'), 'utf8')).trim();
assert.match(nextVersion, semverRe, `Invalid SemVer: ${nextVersion}`);

writeFileSync(join(root, 'VERSION'), `${nextVersion}\n`, 'utf8');

for (const rel of ['package.json', 'app/frontend/package.json', 'app/desktop/windows/src-tauri/tauri.conf.json']) {
  const abs = join(root, rel);
  const data = JSON.parse(readFileSync(abs, 'utf8'));
  data.version = nextVersion;
  writeFileSync(abs, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

for (const rel of [
  'app/desktop/core/Cargo.toml',
  'app/desktop/updates/Cargo.toml',
  'app/desktop/windows/src-tauri/Cargo.toml',
]) {
  const abs = join(root, rel);
  const toml = readFileSync(abs, 'utf8').replace(
    /^version = "[^"]+"$/m,
    `version = "${nextVersion}"`,
  );
  writeFileSync(abs, toml, 'utf8');
}

// Let the package managers refresh their own lockfiles; do not re-resolve Rust registry dependencies.
const childOptions = { cwd: root, stdio: 'inherit' };
execFileSync('cargo', ['update', '--workspace', '--offline'], childOptions);
execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], {
  ...childOptions,
  shell: process.platform === 'win32',
});
execFileSync(process.execPath, [join(root, 'scripts/release/check-version-consistency.mjs')], childOptions);

console.log(`Synchronized release version to ${nextVersion}`);
