import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const checker = 'scripts/release/check-version-consistency.mjs';

test('release check rejects stale npm and Rust lockfiles independently', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'getrich-release-version-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const path of [
    checker, 'VERSION', 'package.json', 'package-lock.json', 'Cargo.lock',
    'app/frontend/package.json', 'app/desktop/core/Cargo.toml',
    'app/desktop/updates/Cargo.toml', 'app/desktop/windows/src-tauri/Cargo.toml',
    'app/desktop/windows/src-tauri/tauri.conf.json',
  ]) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    cpSync(join(root, path), join(dir, path));
  }

  const check = () => spawnSync(process.execPath, [join(dir, checker)], { encoding: 'utf8' });
  const valid = check();
  assert.equal(valid.status, 0, valid.stderr);

  const npmLockPath = join(dir, 'package-lock.json');
  const npmLock = readFileSync(npmLockPath, 'utf8');
  const staleNpmLock = JSON.parse(npmLock);
  staleNpmLock.packages['app/frontend'].version = '0.0.0';
  writeFileSync(npmLockPath, JSON.stringify(staleNpmLock));
  const staleNpm = check();
  assert.notEqual(staleNpm.status, 0);
  assert.match(staleNpm.stderr, /package-lock\.json.*app\/frontend/);
  writeFileSync(npmLockPath, npmLock);

  const cargoLockPath = join(dir, 'Cargo.lock');
  const cargoLock = readFileSync(cargoLockPath, 'utf8');
  writeFileSync(cargoLockPath, cargoLock.replace(/(name = "getrich-desktop-core"\r?\nversion = )"[^"]+"/, '$1"0.0.0"'));
  const staleCargo = check();
  assert.notEqual(staleCargo.status, 0);
  assert.match(staleCargo.stderr, /Cargo\.lock getrich-desktop-core/);
});
