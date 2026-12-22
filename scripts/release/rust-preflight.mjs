import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const pin = readFileSync(join(root, 'rust-toolchain.toml'), 'utf8');
const version = pin.match(/^channel = "(\d+\.\d+\.\d+)"$/m)?.[1];
assert(version, 'rust-toolchain.toml must specify an exact Rust version');
const builder = readFileSync(join(root, 'Dockerfile'), 'utf8')
  .match(/^FROM rust:(\d+\.\d+\.\d+)-bookworm@sha256:[0-9a-f]{64} AS rust-builder$/m)?.[1];
assert.equal(builder, version, 'Dockerfile must pin the same Rust version and an image digest');
const target = process.argv[2];
assert(['install', 'server', 'desktop'].includes(target), 'Use install, server or desktop');

const host = { cwd: root, encoding: 'utf8' };
if (target === 'install') {
  execFileSync('rustup', ['toolchain', 'install', version, '--profile', 'minimal',
    '--component', 'rustfmt', '--component', 'clippy'], { ...host, stdio: 'inherit' });
}
const bin = dirname(execFileSync('rustup', ['which', '--toolchain', version, 'cargo'], host).trim());
const ext = process.platform === 'win32' ? '.exe' : '';
const cargo = join(bin, 'cargo' + ext);
const rustc = join(bin, 'rustc' + ext);
const toolchain = {
  ...host,
  env: {
    ...process.env,
    PATH: [bin, process.env.PATH].filter(Boolean).join(delimiter),
    RUSTC: rustc,
    RUSTDOC: join(bin, 'rustdoc' + ext),
  },
};
const inspect = (command, args) => execFileSync(command, args, toolchain).trim();
const cargoVersion = inspect(cargo, ['--version']);
const compilerVersion = inspect(rustc, ['--version']);
const clippyVersion = inspect(cargo, ['clippy', '--version']);
assert(cargoVersion.startsWith(`cargo ${version} `), cargoVersion);
assert(compilerVersion.startsWith(`rustc ${version} `), compilerVersion);
const [major, minor] = version.split('.');
assert(clippyVersion.startsWith(`clippy 0.${major}.${minor} `), clippyVersion);
console.log([cargoVersion, compilerVersion, clippyVersion].join('\n'));

if (target === 'install') {
  if (process.env.GITHUB_PATH) appendFileSync(process.env.GITHUB_PATH, bin + '\n');
} else {
  const crates = target === 'server'
    ? ['getrich-core', 'getrich-db', 'getrich-agent', 'getrich-infra', 'getrich-integrations', 'getrich-server']
    : ['getrich-desktop-core', 'getrich-desktop-updates', 'getrich-desktop-windows'];
  execFileSync(cargo, ['clippy', '--locked', '--keep-going',
    ...crates.flatMap((crate) => ['-p', crate]), '--all-targets', '--', '-D', 'warnings'],
    { ...toolchain, stdio: 'inherit' });
}
