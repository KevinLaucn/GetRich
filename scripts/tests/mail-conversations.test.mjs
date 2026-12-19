import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');

test('openapi contract exposes all logical mail conversation endpoints and schemas', () => {
  const openapi = JSON.parse(readFileSync(join(root, 'app/contracts/openapi.json'), 'utf8'));
  const expectedPaths = [
    '/api/integrations/nylas/mail/conversation',
    '/api/integrations/nylas/mail/conversations/search',
    '/api/integrations/nylas/mail/conversations/merge',
    '/api/integrations/nylas/mail/conversations/unlink',
    '/api/integrations/nylas/mail/conversations/split',
    '/api/integrations/nylas/mail/conversations/subject',
  ];
  for (const path of expectedPaths) {
    assert.ok(openapi.paths[path], `Expected OpenAPI path ${path}`);
  }
  const schemas = openapi.components?.schemas ?? {};
  assert.ok(schemas.MailConversationMeta, 'Expected MailConversationMeta schema');
  assert.ok(schemas.MailConversationThreadInfo, 'Expected MailConversationThreadInfo schema');
  assert.ok(schemas.MailThreadScopeMode, 'Expected MailThreadScopeMode schema');
  assert.ok(
    schemas.MailThread?.properties?.providerThreadCount,
    'Expected MailThread.providerThreadCount property',
  );
  assert.ok(
    schemas.MailMessageDetail?.properties?.originalThreadId,
    'Expected MailMessageDetail.originalThreadId property',
  );
});

test('generated SDK exports logical conversation operations', () => {
  const sdkSource = readFileSync(
    join(root, 'app/frontend/src/generated/api/sdk.gen.ts'),
    'utf8',
  );
  for (const op of [
    'mailConversationMeta',
    'mailConversationSearch',
    'mailConversationMerge',
    'mailConversationUnlink',
    'mailConversationSplit',
    'mailConversationRename',
  ]) {
    assert.ok(sdkSource.includes(`export const ${op} =`), `Expected generated SDK ${op}`);
  }
});

test('logical mail conversation UI components follow ReUI/Base UI reuse and tooltip copy rules', () => {
  const indicator = readFileSync(
    join(root, 'app/frontend/src/features/mail/MailConversationIndicator.tsx'),
    'utf8',
  );
  const popover = readFileSync(
    join(root, 'app/frontend/src/features/mail/MailConversationPopover.tsx'),
    'utf8',
  );
  assert.ok(indicator.includes('Link2'), 'Expected Link2 icon in MailConversationIndicator');
  assert.ok(
    indicator.includes('这些邮件线程仅在搞钱办内部归并，不影响原始邮件及邮箱服务商的线程结构。'),
    'Expected required tooltip copy',
  );
  assert.ok(indicator.includes('WorkspaceAction'), 'Expected WorkspaceAction primitive');
  assert.ok(popover.includes('AlertDialog'), 'Expected AlertDialog confirmation on unlink/split');
});
