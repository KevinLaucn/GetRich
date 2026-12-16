import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const semverRe = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const version = readFileSync(join(root, 'VERSION'), 'utf8').trim();
assert.match(version, semverRe, `VERSION must be valid SemVer, got: ${version}`);

const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const frontendPkg = JSON.parse(readFileSync(join(root, 'app/frontend/package.json'), 'utf8'));
const tauriConf = JSON.parse(
  readFileSync(join(root, 'app/desktop/windows/src-tauri/tauri.conf.json'), 'utf8'),
);

assert.equal(rootPkg.version, version, `package.json version (${rootPkg.version}) != VERSION (${version})`);
assert.equal(
  frontendPkg.version,
  version,
  `app/frontend/package.json version (${frontendPkg.version}) != VERSION (${version})`,
);
assert.equal(
  tauriConf.version,
  version,
  `tauri.conf.json version (${tauriConf.version}) != VERSION (${version})`,
);

const tagIndex = process.argv.indexOf('--tag');
if (tagIndex !== -1 && process.argv[tagIndex + 1]) {
  const tag = process.argv[tagIndex + 1].replace(/^refs\/tags\//, '');
  assert.equal(tag, `v${version}`, `Git tag (${tag}) must match v${version}`);
}

console.log(`Version consistency verified: v${version}`);
