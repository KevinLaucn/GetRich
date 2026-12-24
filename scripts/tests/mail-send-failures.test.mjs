import assert from 'node:assert/strict';
import test from 'node:test';
import { optimisticMailInlineImages, projectMailSendFailures, projectOptimisticSentAttempts, reconcileOptimisticReplies } from '../../app/frontend/src/features/mail/mail-send-failures.ts';
import { liveMailConversationTitle } from '../../app/frontend/src/features/mail/mail-threads.ts';

test('Sent only replaces accepted local rows with their corresponding formal thread', () => {
  const attempts = [
    { requestKey: 'one', status: 'sent_syncing', threadId: 'formal-A' },
    { requestKey: 'two', status: 'sent_syncing' },
    { requestKey: 'three', status: 'failed', threadId: 'formal-A' },
    { requestKey: 'four', status: 'unconfirmed', threadId: 'formal-A' },
  ];
  const result = projectOptimisticSentAttempts(attempts, new Set(['unrelated', 'formal-A']));
  assert.deepEqual(result.settled, [attempts[0]]);
  assert.deepEqual(result.visible, attempts.slice(1));
});

test('thread heading adopts a substantive newest subject but retains explicit internal titles', () => {
  assert.equal(liveMailConversationTitle('初稿', 'Re: 回复：初稿'), '初稿');
  assert.equal(liveMailConversationTitle('初稿', 'Re: 新主题'), 'Re: 新主题');
  assert.equal(liveMailConversationTitle('初稿', 'Re: 新主题', '手工标题'), '手工标题');
  assert.equal(liveMailConversationTitle('初稿', null), '初稿');
});

test('local reply image bridge includes only well-formed CID raster parts', () => {
  assert.deepEqual(optimisticMailInlineImages([
    { content_id: 'shot.1@facai.invalid', content_type: 'image/png', content: 'AAAA' },
    { content_type: 'image/png', content: 'AAAA' },
    { content_id: 'missing mime', content: 'AAAA' },
    { content_id: 'svg', content_type: 'image/svg+xml', content: 'AAAA' },
    { content_id: 'bad', content_type: 'image/png', content: 'https://example.test' },
  ]), { 'shot.1@facai.invalid': 'data:image/png;base64,AAAA' });
});

test('only verified failures and hard bounces appear on Sent', () => {
  const failed = { jobId: 'failed', state: 'failed' };
  const ambiguous = { jobId: 'unknown', state: 'unconfirmed' };
  const complete = { jobId: 'done', state: 'sent' };
  const bounce = { jobId: 'bounced', state: 'sent', deliveryFailure: { threadIds: ['known', 'original'] } };
  const legacyBounce = { jobId: 'old', state: 'sent', deliveryFailure: { smtpCode: 550 } };
  const projected = projectMailSendFailures([ambiguous, complete, failed, bounce, legacyBounce]);
  assert.deepEqual(projected.failedAttempts, [failed]);
  assert.deepEqual([...projected.bouncedThreadIds], ['known', 'original']);
  assert.equal(projected.hasFailure, true);
  assert.equal(projected.failureCount, 3);
  assert.equal(projectMailSendFailures([legacyBounce]).hasFailure, true);
  assert.equal(projectMailSendFailures([legacyBounce]).failureCount, 1);
  assert.equal(projectMailSendFailures([complete, ambiguous, { state: 'cancelled' }, { state: 'pending' }]).hasFailure, false);
  assert.equal(projectMailSendFailures([complete, ambiguous, { state: 'cancelled' }, { state: 'pending' }]).failureCount, 0);
});

test('reconcileOptimisticReplies keeps optimistic A when another device sends B, and replaces A only on authoritative ID match', () => {
  const optA = {
    requestKey: 'req-a',
    jobId: 'job-a',
    accountId: 'acc-1',
    threadId: 'thread-1',
    status: 'sent_syncing',
    matchedMessageId: 'opaque-msg-a',
    message: { id: 'optimistic:req-a', sent: false, body: 'Reply A' },
  };
  const optNoId = {
    requestKey: 'req-c',
    jobId: 'job-c',
    accountId: 'acc-1',
    threadId: 'thread-1',
    status: 'sent_syncing',
    message: { id: 'optimistic:req-c', sent: false, body: 'Reply C' },
  };
  const incoming1 = { id: 'opaque-msg-1', sent: false, body: 'Original' };
  const otherDeviceSentB = { id: 'opaque-msg-b', sent: true, body: 'Sent from phone B' };
  const formalA = { id: 'opaque-msg-a', sent: true, body: 'Reply A' };

  // Another device's sent message B arrives first -> A and C MUST remain visible
  const step1 = reconcileOptimisticReplies([incoming1, otherDeviceSentB], [optA, optNoId]);
  assert.deepEqual(step1.matchedRequestKeys, []);
  assert.deepEqual(step1.visibleOptimistic.map((x) => x.requestKey), ['req-a', 'req-c']);

  // Formal A arrives -> A is replaced cleanly, C (without authoritative ID) remains visible
  const step2 = reconcileOptimisticReplies([incoming1, otherDeviceSentB, formalA], [optA, optNoId]);
  assert.deepEqual(step2.matchedRequestKeys, ['req-a']);
  assert.deepEqual(step2.visibleOptimistic.map((x) => x.requestKey), ['req-c']);
});

import { mailSendPresentation, mailSendRejectionReason } from '../../app/frontend/src/features/mail/mail-send-failures.ts';

test('known failure distinguishes proven saved draft from unverified persistence', () => {
  const unknown = mailSendPresentation('failed', 'identity_changed_reauth_required');
  assert.equal(unknown.category, 'not_sent');
  assert.ok(!unknown.detail.includes('草稿已保留'));
  assert.equal(unknown.actionLabel, '查看发送记录');
  const saved = mailSendPresentation('failed', 'mail_draft_conflict', 'saved');
  assert.match(saved.detail, /草稿已保留/);
  assert.equal(saved.actionLabel, '打开草稿');
  const unsaved = mailSendPresentation('failed', 'database_unavailable', 'unsaved');
  assert.match(unsaved.detail, /草稿尚未保存/);
  assert.ok(!unsaved.detail.includes('草稿已保留'));
});

test('unknown and retry never grant permission to send again; accepted archive failure stays accepted', () => {
  const unknown = mailSendPresentation('unconfirmed', 'database_unavailable', 'saved');
  assert.equal(unknown.category, 'unknown');
  assert.match(unknown.detail, /不会自动重发/);
  const pending = mailSendPresentation('pending', 'provider_auth_retry');
  assert.equal(pending.category, 'waiting');
  assert.match(pending.detail, /安全重试/);
  assert.equal(mailSendPresentation('sent', 'mail_sent_archive_pending').category, 'accepted');
  const failedArchive = mailSendPresentation('sent', 'mail_sent_archive_failed');
  assert.equal(failedArchive.category, 'accepted');
  assert.match(failedArchive.detail, /无须重新发送/);
  assert.equal(mailSendRejectionReason('not_a_known_code'), undefined);
});

test('a previous pending send is described as an existing record, not rejected mail', () => {
  assert.match(mailSendRejectionReason('mail_draft_send_active'), /已有发送记录/);
  assert.equal(mailSendPresentation('running').category, 'waiting');
});

test('only a proven failure with a saved draft offers a reauthorization link', () => {
  const revoked = mailSendPresentation('failed', 'provider_auth', 'saved');
  assert.equal(revoked.title, '邮箱授权已失效');
  assert.equal(revoked.settingsHref, '/app/settings/mail');
  assert.equal(revoked.actionLabel, '重新授权');
  assert.equal(mailSendPresentation('unconfirmed', 'provider_auth', 'saved').settingsHref, undefined);
  assert.equal(mailSendPresentation('failed', 'provider_auth', 'unknown').settingsHref, undefined);
});

test('provider accepted without verified SENT is not unknown or confirmed success', () => {
  const result = mailSendPresentation('unconfirmed', 'send_accepted_reconciling');
  assert.equal(result.category, 'accepted');
  assert.match(result.title, /已发送箱待核对/);
  assert.match(result.detail, /请勿再次发送/);
  assert.equal(mailSendPresentation('unconfirmed').category, 'unknown');
});

test('terminal send evidence requires manual verification, never a resend', () => {
  const accepted = mailSendPresentation('unconfirmed', 'send_accepted_unconfirmed');
  const unknown = mailSendPresentation('unconfirmed', 'send_unconfirmed');
  assert.equal(accepted.category, 'accepted');
  assert.equal(unknown.category, 'unknown');
  for (const result of [accepted, unknown]) {
    assert.match(result.title, /人工核对/);
    assert.match(result.detail, /自动核对已结束/);
    assert.match(result.detail, /不要再次发送/);
    assert.equal(result.actionLabel, '查看发送记录');
  }
});
