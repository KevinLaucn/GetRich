import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

test('service worker safePath allows mail threads, chat conversations and rejects external URLs', () => {
  const swSource = readFileSync(
    resolve(process.cwd(), 'app/frontend/public/mail-push-sw.js'),
    'utf8',
  );
  // Extract safePath and its regex constants safely in isolation
  const match = swSource.match(/const mailThread[\s\S]*?function safePath\(path, kind\) \{[\s\S]*?\n\}/);
  assert.ok(match, 'safePath helper must exist in mail-push-sw.js');
  const safePath = new Function(`${match[0]}; return safePath;`)();

  const validUuid = '11111111-2222-3333-4444-555555555555';
  assert.equal(safePath(`/app/mail?thread=${validUuid}`, 'mail'), `/app/mail?thread=${validUuid}`);
  assert.equal(safePath('/app/chat?conversation=acc_1:conv_2', 'chat'), '/app/chat?conversation=acc_1:conv_2');
  assert.equal(safePath('/app/chat', 'chat'), '/app/chat');
  const connectionPath = `/app/chat?conversation=${encodeURIComponent(validUuid + ':opaque/a?b&c')}`;
  assert.equal(safePath(connectionPath, 'chat'), connectionPath);
  assert.equal(safePath('/app/chat?conversation=' + validUuid + '%3A%0A', 'chat'), '/app/chat');
  assert.equal(safePath(connectionPath + '&redirect=https://evil.test', 'chat'), '/app/chat');

  // External URLs, javascript: and unverified paths must fall back cleanly
  assert.equal(safePath('https://evil.example.test/phish', 'chat'), '/app/chat');
  assert.equal(safePath('javascript:alert(1)', 'mail'), '/app/mail');
  assert.equal(safePath('/app/mail?thread=not-a-uuid', 'mail'), '/app/mail');
});
