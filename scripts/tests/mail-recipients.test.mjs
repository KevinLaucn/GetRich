import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addMailRecipients,
  normalizeSendRecipients,
  recipientIdentity,
  replyRecipientNames,
  replyRecipients,
} from '../../app/frontend/src/features/mail/mail-recipients.ts';

test('reply keeps original visible recipients, omitting the current mailbox and duplicates', () => {
  assert.deepEqual(
    replyRecipients(
      {
        from: 'Buyer',
        fromEmail: 'buyer@example.test',
        to: 'Studio <studio@example.test>, sales@example.test',
        cc: 'Buyer <Buyer@example.test>, proof@example.test, STUDIO@example.test',
        bcc: 'private@example.test',
      },
      'studio@example.test',
    ),
    { to: 'buyer@example.test, sales@example.test', cc: 'proof@example.test' },
  );
});

test('reply uses Reply-To for a one-to-one message and preserves recipients of outgoing mail', () => {
  assert.deepEqual(
    replyRecipients(
      { from: 'Buyer', replyTo: 'answer@example.test', to: 'studio@example.test' },
      'studio@example.test',
    ),
    { to: 'answer@example.test', cc: '' },
  );
  assert.deepEqual(
    replyRecipients(
      { direction: 'outgoing', to: 'buyer@example.test', cc: 'proof@example.test' },
      'studio@example.test',
    ),
    { to: 'buyer@example.test', cc: 'proof@example.test' },
  );
});

test('recipient chips append addresses individually and deduplicate without losing names', () => {
  const original = 'buyer@example.test';
  assert.equal(
    addMailRecipients(original, 'BUYER@example.test; proof@example.test'),
    'buyer@example.test, proof@example.test',
  );
  assert.equal(addMailRecipients(original, 'proof'), null);
  assert.deepEqual(
    recipientIdentity(original, replyRecipientNames({ fromEmail: original, from: 'Buyer Name' })),
    {
      name: 'Buyer Name',
      email: original,
    },
  );
});

test('send deduplicates To/Cc and Bcc separately, preserves aliases, rejects hidden/public overlap', () => {
  const r = (email) => ({ name: '', email });
  assert.deepEqual(normalizeSendRecipients({
    to: [r('buyer@example.test'), r('BUYER@example.test')],
    cc: [r('Buyer@example.test'), r('buyer+proof@example.test')],
    bcc: [r('hidden@example.test'), r('HIDDEN@example.test')],
  }), { to: [r('buyer@example.test')], cc: [r('buyer+proof@example.test')], bcc: [r('hidden@example.test')] });
  assert.throws(() => normalizeSendRecipients({
    to: [r('buyer@example.test')], cc: [], bcc: [r('BUYER@example.test')],
  }), /密送/);
  assert.throws(() => normalizeSendRecipients({
    to: [r('other@example.test')], cc: [r('buyer@example.test')], bcc: [r('BUYER@example.test')],
  }), /密送/);
});
