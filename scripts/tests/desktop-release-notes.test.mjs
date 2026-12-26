import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseDesktopReleaseNotes,
  releaseNoteBlocks,
} from '../../app/frontend/src/features/desktop/desktop-release-notes.ts';

test('metadata-only manifest has no invented changelog, preserves official links', () => {
  assert.deepEqual(
    parseDesktopReleaseNotes(
      'GetRich 0.1.63\nClient source: https://example.test/CLIENT-SOURCE.txt\nLicenses: https://example.test/CLIENT-LICENSES.txt',
      '0.1.63',
    ),
    {
      body: '',
      sourceUrl: 'https://example.test/CLIENT-SOURCE.txt',
      licenseUrl: 'https://example.test/CLIENT-LICENSES.txt',
    },
  );
});
test('actual multilingual release notes and long text remain literal, including markdown or HTML', () => {
  const body = '## 修复\n- 修复更新窗口\n<script>alert(1)</script>\n' + 'x'.repeat(900);
  assert.equal(
    parseDesktopReleaseNotes(
      `GetRich 0.1.64\r\n${body}\r\nClient source: https://example.test/source`,
      '0.1.64',
    ).body,
    body,
  );
});
test('legal link metadata never enables unsafe protocols or embedded credentials', () => {
  const parsed = parseDesktopReleaseNotes(
    'GetRich 0.1.63\nClient source: javascript:alert(1)\nLicenses: https://user:pw@example.test/',
    '0.1.63',
  );
  assert.equal(parsed.body, '');
  assert.equal(parsed.sourceUrl, undefined);
  assert.equal(parsed.licenseUrl, undefined);
});

test('render blocks support real changelog headings and lists without interpreting HTML', () => {
  assert.deepEqual(releaseNoteBlocks('### 修复\n- 正文\n- 附件\n\n### 改善\n- UI\n\n<iframe>'), [
    { kind: 'heading', text: '修复' },
    { kind: 'list', items: ['正文', '附件'] },
    { kind: 'heading', text: '改善' },
    { kind: 'list', items: ['UI'] },
    { kind: 'paragraph', text: '<iframe>' },
  ]);
});
