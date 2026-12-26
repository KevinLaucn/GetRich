import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractChangelogNotes, requireChangelogNotes, releaseChangesFromArtifact } from '../release/changelog-notes.mjs';
import { prepareWindowsUpdate } from '../release/publish-windows-update.mjs';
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
    assert.match(result.sourceUrl.href, /\/1\.2\.3\/CLIENT-SOURCE\.txt$/);
    assert.match(result.licenseUrl.href, /\/1\.2\.3\/CLIENT-LICENSES\.txt$/);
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
