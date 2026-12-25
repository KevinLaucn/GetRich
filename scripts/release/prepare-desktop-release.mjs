import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const version = readFileSync(join(root, 'VERSION'), 'utf8').trim();
const bundleDir = process.argv[2] ?? join(root, 'target/release/bundle/nsis');
const outDir = process.argv[3] ?? bundleDir;

export function extractChangelogNotes(changelogText, targetVersion) {
  const escaped = targetVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headingRe = new RegExp(`^## \\[${escaped}\\][^\\n]*\\n([\\s\\S]*?)(?=^## \\[|$)`, 'm');
  const match = changelogText.match(headingRe);
  if (match && match[1].trim()) return match[1].trim();
  const unreleased = changelogText.match(/^## \[Unreleased\][^\n]*\n([\s\S]*?)(?=^## \[|$)/m);
  return unreleased?.[1]?.trim() ?? `GetRich v${targetVersion}`;
}

const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
const notes = extractChangelogNotes(changelog, version);
let releaseNotes = notes;
if (existsSync(bundleDir)) {
  const dir = join(root, 'dist/licenses');
  const source = readFileSync(join(dir, 'GETRICH-CLIENT-SOURCE.txt'), 'utf8');
  const match = source.match(/^Source identity: ([a-f0-9]{40})$/m);
  assert.ok(match, 'Missing release corresponding-source identity');
  if (process.env.GITHUB_SHA)
    assert.equal(match[1], process.env.GITHUB_SHA, 'Source notice does not identify the CI build');
  assert.ok(
    !source.includes('Unpublished local build'),
    'Cannot publish a local-build source notice',
  );
  const licenses = readFileSync(join(dir, 'LICENSES.txt'), 'utf8');
  assert.ok(
    licenses.includes('GNU GENERAL PUBLIC LICENSE') &&
      licenses.includes('Bitwarden') &&
      licenses.includes('Rust webview2-com@'),
  );
  copyFileSync(join(dir, 'GETRICH-CLIENT-SOURCE.txt'), join(outDir, 'CLIENT-SOURCE.txt'));
  copyFileSync(join(dir, 'LICENSES.txt'), join(outDir, 'CLIENT-LICENSES.txt'));
  releaseNotes += `\n\n## Client source and license notices\n\n- [Corresponding source (exact build commit)](https://github.com/KevinLaucn/GetRich/archive/${match[1]}.tar.gz)\n- [Client source details](https://github.com/KevinLaucn/GetRich/releases/download/v${version}/CLIENT-SOURCE.txt)\n- [Client and third-party licenses](https://github.com/KevinLaucn/GetRich/releases/download/v${version}/CLIENT-LICENSES.txt)\n`;
}
writeFileSync(join(outDir, 'RELEASE_NOTES.md'), `${releaseNotes}\n`, 'utf8');

if (existsSync(bundleDir)) {
  const files = readdirSync(bundleDir).filter(
    (name) => name.endsWith('.exe') || name.endsWith('.sig') || name === 'latest.json',
  );
  assert(
    files.some((f) => f.endsWith('-setup.exe')),
    'Missing Windows NSIS installer (.exe)',
  );
  const sums = [
    ...files.map((name) => [name, bundleDir]),
    ...['CLIENT-SOURCE.txt', 'CLIENT-LICENSES.txt'].map((name) => [name, outDir]),
  ]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, dir]) => {
      const digest = createHash('sha256')
        .update(readFileSync(join(dir, name)))
        .digest('hex');
      return `${digest}  ${name}`;
    })
    .join('\n');
  writeFileSync(join(outDir, 'SHA256SUMS'), `${sums}\n`, 'utf8');
  console.log(`Prepared release artifacts & SHA256SUMS for v${version}`);
} else {
  console.log(`Extracted release notes for v${version} (no bundle directory at ${bundleDir})`);
}
