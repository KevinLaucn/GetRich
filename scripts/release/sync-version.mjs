import assert from 'node:assert/strict';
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

console.log(`Synchronized release version to ${nextVersion}`);
