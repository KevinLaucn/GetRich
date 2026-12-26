import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');

test('mail-reader-document.css enforces Shadow DOM isolation via all:initial and independent document defaults', () => {
  const css = readFileSync(
    join(root, 'app/frontend/src/features/mail/mail-reader-document.css'),
    'utf8',
  );
  assert.ok(css.includes('all: initial;'), 'Shadow host must reset inherited host styles');
  assert.ok(css.includes('color-scheme: light;'), 'Shadow host must isolate color-scheme from host dark mode');
  assert.ok(css.includes('[data-mail-plain]'), 'Plain text emails must render inside isolated Shadow DOM styling');
  assert.ok(!css.includes('var(--foreground)'), 'Reader host must not inherit app theme foreground token');
});

test('mail-reader-document.ts supports full HTML document parsing, legacy attributes, modern CSS layout, and strict security', () => {
  const src = readFileSync(
    join(root, 'app/frontend/src/features/mail/mail-reader-document.ts'),
    'utf8',
  );
  assert.match(src, /parseRichHtmlSource\(body \?\? '', true\)/, 'Reader must begin with one full HTML document parse including head/body');
  assert.ok(src.includes('applyLegacyHtmlAttributes'), 'Reader must preserve legacy HTML attributes (bgcolor, font, align, etc.)');
  assert.ok(src.includes('linear-gradient'), 'Reader must allow safe gradient values');
  assert.ok(src.includes('/\\burl\\s*\\(/i'), 'Reader must block url() resource functions in CSS');
  assert.ok(src.includes(':host|::|:has'), 'Reader must block host/part/slotted CSS selector escapes');
  assert.ok(src.includes('wrapPlainTextBody'), 'Reader must wrap plain text emails for Shadow DOM isolation');
});

test('safe-rich-html.ts uses inert DOMParser when fullDocument is enabled', () => {
  const src = readFileSync(
    join(root, 'app/frontend/src/components/editor/safe-rich-html.ts'),
    'utf8',
  );
  assert.ok(src.includes("new DOMParser().parseFromString(html, 'text/html')"));
  assert.ok(src.includes('skipTags'));
  assert.ok(src.includes("'SCRIPT'"));
  assert.ok(src.includes("'IFRAME'"));
});

test('MailReaderDocument.tsx avoids redundant Shadow DOM replacement for identical prepared trees', () => {
  const src = readFileSync(
    join(root, 'app/frontend/src/features/mail/MailReaderDocument.tsx'),
    'utf8',
  );
  assert.ok(src.includes('mountedReaderState'));
  assert.ok(src.includes('shadowRoot ?? element.attachShadow'));
  assert.ok(src.includes('MailImageSourceOverlay'));
  assert.ok(src.includes('getMailReaderImageSource'));
});

test('PR 1 mail image source resolution records cid, data, and sanitized external host without leaking query strings', () => {
  const docSrc = readFileSync(
    join(root, 'app/frontend/src/features/mail/mail-reader-document.ts'),
    'utf8',
  );
  assert.ok(docSrc.includes('resolveMailImageSourceMeta'));
  assert.ok(docSrc.includes('mediaSources'));
  assert.ok(docSrc.includes('isMailImageSourceEnabled'));

  const pasteSrc = readFileSync(
    join(root, 'app/frontend/src/components/editor/RichTextPaste.tsx'),
    'utf8',
  );
  assert.ok(pasteSrc.includes('RichTextMailImageSourceContext'));
  assert.ok(pasteSrc.includes('将以 CID 随信发送'));
  // Ensure exportDOM / exportJSON do not include any badge markup or internal attributes.
  const exportDomMatch = pasteSrc.match(/exportDOM\(\):\s*DOMExportOutput\s*\{[\s\S]*?\n\s*\}/);
  assert.ok(exportDomMatch && !exportDomMatch[0].includes('将以 CID 随信发送'));
});
