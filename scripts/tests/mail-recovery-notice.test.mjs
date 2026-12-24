import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recoveredMailSummaryContent } from '../../app/contracts/mail/notification-content.mjs';

test('recovered count remains safe when mail preview is disabled', () => {
  const event = {
    kind: 'mail_new', path: '/app/mail', target: { type: 'mail_thread', threadId: '' },
    title: '邮件同步恢复', description: '已同步 5 封离线期间的新邮件。',
    previewRedacted: true, subtitle: 'private content must never be shown',
  };
  assert.deepEqual(recoveredMailSummaryContent(event), {
    title: '邮件同步恢复', description: '已同步 5 封离线期间的新邮件。',
  });
  assert.equal(recoveredMailSummaryContent({ ...event, description: event.description + 'private text' }), null);
  assert.equal(recoveredMailSummaryContent({ ...event, target: { type: 'mail_thread', threadId: 'real-thread' } }), null);
  assert.equal(recoveredMailSummaryContent({ ...event, description: '已同步 1001 封离线期间的新邮件。' }), null);
  assert.equal(recoveredMailSummaryContent({ ...event, title: 'other subject' }), null);
});
