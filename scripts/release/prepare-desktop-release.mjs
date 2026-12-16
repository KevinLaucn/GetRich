import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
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
writeFileSync(join(outDir, 'RELEASE_NOTES.md'), `${notes}\n`, 'utf8');

if (existsSync(bundleDir)) {
  const files = readdirSync(bundleDir).filter((name) =>
    name.endsWith('.exe') || name.endsWith('.sig') || name === 'latest.json',
  );
  assert(files.some((f) => f.endsWith('-setup.exe')), 'Missing Windows NSIS installer (.exe)');
  const sums = files
    .sort()
    .map((name) => {
      const digest = createHash('sha256').update(readFileSync(join(bundleDir, name))).digest('hex');
      return `${digest}  ${name}`;
    })
    .join('\n');
  writeFileSync(join(outDir, 'SHA256SUMS'), `${sums}\n`, 'utf8');
  console.log(`Prepared release artifacts & SHA256SUMS for v${version}`);
} else {
  console.log(`Extracted release notes for v${version} (no bundle directory at ${bundleDir})`);
}
