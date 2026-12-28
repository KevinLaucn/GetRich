import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { dependencyInputs, writePlan } from '../build/rust-dependencies.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('Docker plan contains all workspace manifests and server binary targets', t => {
  const dir = mkdtempSync(join(tmpdir(), 'getrich-recipe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plan = join(dir, 'recipe');
  const inputs = dependencyInputs(root);
  writePlan(inputs, plan);
  for (const [, member] of inputs.get('Cargo.toml').matchAll(/^\s*"(app\/[^"]+)",/gm)) {
    const manifest = member + '/Cargo.toml';
    assert.equal(readFileSync(join(plan, manifest), 'utf8'), inputs.get(manifest));
    for (const [, path] of inputs.get(manifest).matchAll(/^path = "([^"]+\.rs)"/gm)) {
      assert.match(readFileSync(join(plan, member, path), 'utf8'), /fn main\(\)/);
    }
  }
  assert.deepEqual(dependencyInputs(plan), inputs);
});

test('desktop version bumps preserve cache inputs, third-party and feature changes invalidate them', t => {
  const dir = mkdtempSync(join(tmpdir(), 'getrich-dependencies-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plan = join(dir, 'recipe');
  const inputs = dependencyInputs(root);
  writePlan(inputs, plan);
  const release = /^(name = "getrich-desktop-(?:windows|core|updates)"\nversion = )"0\.0\.0"/gm;
  assert.equal([...inputs.get('Cargo.lock').matchAll(release)].length, 3);
  for (const [file, text] of inputs) {
    if (file === 'Cargo.lock' || file.startsWith('app/desktop/')) {
      writeFileSync(join(plan, file), text.replace(release, '$1"1.2.3"').replaceAll('\n', '\r\n'));
    }
  }
  assert.deepEqual(dependencyInputs(plan), inputs);
  const lock = inputs.get('Cargo.lock');
  writeFileSync(join(plan, 'Cargo.lock'), lock.replace(/^checksum = ".+"$/m, 'checksum = "changed"'));
  assert.notEqual(dependencyInputs(plan).get('Cargo.lock'), lock);
  const server = 'app/backend/crates/getrich-server/Cargo.toml';
  writeFileSync(join(plan, server), inputs.get(server).replace('local-vaultwarden-test =', 'changed ='));
  assert.notEqual(dependencyInputs(plan).get(server), inputs.get(server));
});
