import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { releaseChangesFromArtifact } from './changelog-notes.mjs';

export function prepareWindowsUpdate(version, bundleDir, noticeDir = bundleDir) {
  assert.match(
    version,
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/,
    'Release version required',
  );
  const installers = readdirSync(bundleDir).filter((name) => name.endsWith('-setup.exe'));
  const name = `GetRich_${version}_x64-setup.exe`;
  assert.deepEqual(installers, [name], 'Expected exactly one x64 installer for this version');
  const signature = readFileSync(join(bundleDir, `${name}.sig`), 'utf8').trim();
  assert.match(signature, /^[A-Za-z0-9+/]+={0,2}$/, 'Missing or malformed Tauri signature');
  const sourceFile = join(noticeDir, 'CLIENT-SOURCE.txt');
  const licenseFile = join(noticeDir, 'CLIENT-LICENSES.txt');
  const identity = readFileSync(sourceFile, 'utf8').match(/^Source identity: ([a-f0-9]{40})$/m);
  assert.ok(identity, 'Missing corresponding source identity for update');
  assert.ok(
    readFileSync(licenseFile, 'utf8').includes('GNU GENERAL PUBLIC LICENSE'),
    'Missing client GPL license notice',
  );
  // Keep the standard updater schema. Public source and license details are
  // linked in its notes; both text files are immutable, versioned artifacts.
  const releaseBase = new URL(`https://github.com/KevinLaucn/GetRich/releases/download/v${version}/`);
  const sourceUrl = new URL('CLIENT-SOURCE.txt', releaseBase);
  const licenseUrl = new URL('CLIENT-LICENSES.txt', releaseBase);
  const sourceArchive = `https://github.com/KevinLaucn/GetRich/archive/${identity[1]}.tar.gz`;
  const changes = releaseChangesFromArtifact(readFileSync(join(noticeDir, 'RELEASE_NOTES.md'), 'utf8'));
  const notes = `${changes}\n\nClient source: ${sourceUrl.href}\nLicenses: ${licenseUrl.href}`;
  const url = new URL(name, releaseBase);
  const platforms = Object.fromEntries(
    ['windows-x86_64', 'windows-x86_64-nsis'].map((key) => [key, { url: url.href, signature }]),
  );
  return {
    sourceUrl,
    licenseUrl,
    sourceArchive,
    manifest: { version, notes, platforms },
  };
}
