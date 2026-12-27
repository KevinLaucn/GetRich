import assert from 'node:assert/strict';
import test from 'node:test';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractChangelogNotes, requireChangelogNotes, releaseChangesFromArtifact } from '../release/changelog-notes.mjs';
import { prepareWindowsUpdate } from '../release/prepare-windows-update.mjs';
import { prepareClientNotices } from '../release/prepare-client-notices.mjs';

test('stable Windows update includes version-pinned source and license links without changing platform schema', () => {
  const dir = mkdtempSync(join(tmpdir(), 'getrich-source-release-'));
  try {
    const sha = '1'.repeat(40);
    const version = '1.2.3';
    const installer = 'GetRich_1.2.3_x64-setup.exe';
    writeFileSync(join(dir, installer), 'synthetic installer');
    writeFileSync(join(dir, installer + '.sig'), 'YQ==');
    assert.throws(() => prepareWindowsUpdate(version, dir), /CLIENT-SOURCE/);
    writeFileSync(join(dir, 'CLIENT-SOURCE.txt'), 'Source identity: not-a-commit\n');
    writeFileSync(join(dir, 'CLIENT-LICENSES.txt'), 'GNU GENERAL PUBLIC LICENSE');
    assert.throws(() => prepareWindowsUpdate(version, dir), /source identity/);
    writeFileSync(join(dir, 'CLIENT-SOURCE.txt'), 'Source identity: ' + sha + '\n');
    writeFileSync(join(dir, 'RELEASE_NOTES.md'), '### 修复\n\n- 修复邮件同步。\n- 修复桌面布局。\n\n## Client source and license notices\n\n- Old link');
    const result = prepareWindowsUpdate(version, dir);
    assert.equal(
      result.sourceArchive,
      'https://github.com/KevinLaucn/GetRich/archive/' + sha + '.tar.gz',
    );
    assert.match(result.sourceUrl.href, /\/v1\.2\.3\/CLIENT-SOURCE\.txt$/);
    assert.match(result.licenseUrl.href, /\/v1\.2\.3\/CLIENT-LICENSES\.txt$/);
    assert.match(result.manifest.notes, /修复邮件同步。/);
    assert.match(result.manifest.notes, /修复桌面布局。/);
    assert.doesNotMatch(result.manifest.notes, /Old link/);
    assert.match(result.manifest.notes, /CLIENT-SOURCE\.txt/);
    assert.match(result.manifest.notes, /CLIENT-LICENSES\.txt/);
    assert.deepEqual(Object.keys(result.manifest.platforms), [
      'windows-x86_64',
      'windows-x86_64-nsis',
    ]);
    assert.equal(result.manifest.platforms['windows-x86_64'].signature, 'YQ==');
    assert.equal(result.manifest.platforms['windows-x86_64'].url, 'https://github.com/KevinLaucn/GetRich/releases/download/v1.2.3/GetRich_1.2.3_x64-setup.exe');
    assert.deepEqual(result.manifest.platforms['windows-x86_64-nsis'], result.manifest.platforms['windows-x86_64']);
    assert.doesNotMatch(JSON.stringify(result.manifest), /r2\.dev/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('client notice generation rejects malformed release source identities before touching dependencies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'getrich-source-identity-'));
  try {
    mkdirSync(join(dir, 'assets'));
    assert.throws(
      () => prepareClientNotices(dir, { commit: 'main', requireCommit: true }),
      /Invalid source commit/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release notes retain complete sections and cannot fall back to unrelated versions', () => {
  const changelog = '# Changelog\n\n## [Unreleased]\n- New work\n\n## [1.2.3] - 2026-12-26\n\n### 修复\n\n- A\n- B\n\n### 改善\n- C\n\n## [1.2.2]\n- Old';
  assert.equal(requireChangelogNotes(changelog, '1.2.3'), '### 修复\n\n- A\n- B\n\n### 改善\n- C');
  assert.equal(extractChangelogNotes(changelog, '1.2.2'), '- Old');
  assert.throws(() => requireChangelogNotes(changelog, '1.2.4'), /Missing release notes/);
  assert.throws(() => requireChangelogNotes('## [1.2.3]\n\n## [1.2.2]\n- old', '1.2.3'), /Missing release notes/);
  assert.throws(() => releaseChangesFromArtifact('\n## Client source and license notices\n\n- Only license'), /no actual version changes/);
});

test('Windows release preparation writes a signed GitHub manifest and checksums from the exact version', () => {
  const root = mkdtempSync(join(tmpdir(), 'getrich-release-fixture-'));
  try {
    const sha = '2'.repeat(40);
    const version = '1.2.3';
    const bundle = join(root, 'bundle');
    const output = join(root, 'output');
    const scripts = join(root, 'scripts/release');
    const licenses = join(root, 'dist/licenses');
    for (const path of [bundle, output, scripts, licenses]) mkdirSync(path, { recursive: true });
    for (const name of ['changelog-notes.mjs', 'prepare-windows-update.mjs', 'prepare-desktop-release.mjs']) {
      copyFileSync(new URL('../release/' + name, import.meta.url), join(scripts, name));
    }
    writeFileSync(join(root, 'VERSION'), version);
    writeFileSync(join(root, 'CHANGELOG.md'), '## [1.2.3]\n\n- 本次真实更新。\n\n## [1.2.2]\n- 旧版本。');
    writeFileSync(join(licenses, 'GETRICH-CLIENT-SOURCE.txt'), 'Source identity: ' + sha);
    writeFileSync(join(licenses, 'LICENSES.txt'), 'GNU GENERAL PUBLIC LICENSE\nBitwarden\nRust webview2-com@');
    writeFileSync(join(bundle, 'GetRich_1.2.3_x64-setup.exe'), 'synthetic installer');
    writeFileSync(join(bundle, 'GetRich_1.2.3_x64-setup.exe.sig'), 'YQ==');
    execFileSync(process.execPath, [join(scripts, 'prepare-desktop-release.mjs'), bundle, output], {
      env: { ...process.env, GITHUB_SHA: sha },
    });
    const manifest = JSON.parse(readFileSync(join(output, 'latest.json'), 'utf8'));
    assert.equal(manifest.version, version);
    assert.match(manifest.notes, /本次真实更新/);
    assert.doesNotMatch(manifest.notes, /旧版本/);
    assert.equal(manifest.platforms['windows-x86_64'].signature, 'YQ==');
    const checksums = readFileSync(join(output, 'SHA256SUMS'), 'utf8').trim().split('\n');
    assert.equal(checksums.length, 6);
    for (const line of checksums) {
      const [hash, name] = line.split('  ');
      const dir = name.endsWith('.exe') || name.endsWith('.sig') ? bundle : output;
      assert.equal(createHash('sha256').update(readFileSync(join(dir, name))).digest('hex'), hash);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
