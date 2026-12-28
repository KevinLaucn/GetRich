import { createHash } from 'node:crypto';
import { globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

// Only the three desktop workspace versions change on every release. Keep all
// third-party versions, checksums, feature flags and dependency edges intact.
export function dependencyInputs(dir) {
  const read = file => readFileSync(join(dir, file), 'utf8').replaceAll('\r\n', '\n');
  const inputs = new Map([
    ['Cargo.toml', read('Cargo.toml')],
    ['Cargo.lock', read('Cargo.lock').replace(
      /^(name = "getrich-desktop-(?:core|updates|windows)"\nversion = )"[^"]+"/gm, '$1"0.0.0"',
    )],
  ]);
  const manifests = globSync([
    'app/backend/crates/*/Cargo.toml', 'app/desktop/*/Cargo.toml', 'app/desktop/windows/src-tauri/Cargo.toml',
  ], { cwd: dir });
  for (const path of manifests.sort()) {
    const file = path.replaceAll('\\', '/');
    const text = read(file);
    inputs.set(file, file.startsWith('app/desktop/')
      ? text.replace(/^version = "[^"]+"/m, 'version = "0.0.0"')
      : text);
  }
  return inputs;
}

// Cargo needs targets to resolve the locked graph. This disposable workspace
// never overlays the checkout. Its own artifacts are cleaned before reuse.
export function writePlan(inputs, output) {
  mkdirSync(output);
  for (const [file, text] of inputs) {
    const target = join(output, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
    if (!file.startsWith('app/')) continue;
    const src = join(dirname(target), 'src');
    mkdirSync(src);
    writeFileSync(join(src, 'lib.rs'), '');
    for (const [, bin] of text.matchAll(/^path = "src\/bin\/([\w-]+\.rs)"/gm)) {
      mkdirSync(join(src, 'bin'), { recursive: true });
      writeFileSync(join(src, 'bin', bin), 'fn main() {}\n');
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const inputs = dependencyInputs(root);
  if (process.argv[2] === '--key') {
    const hash = createHash('sha256').update(readFileSync(join(root, 'rust-toolchain.toml')));
    for (const [name, text] of inputs) hash.update(name).update('\0').update(text).update('\0');
    console.log(hash.digest('hex'));
  } else if (process.argv[2] === '--plan' && process.argv[3]) {
    writePlan(inputs, process.argv[3]);
  } else {
    throw new Error('Expected --key or --plan <new directory>');
  }
}
