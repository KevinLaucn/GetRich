import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addMailRecipients,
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
