import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addMailRecipients,
  mailRecipients,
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

test('RFC 5322 structured address parsing handles quoted commas, escapes, comments, groups, and CJK', () => {
  const list = mailRecipients(
    '"Doe, John" <john@example.test>, "张 \\"小\\" 三, 经理" (VIP, 销售) <zhang@example.test>, Team: a@example.test, b@example.test;, Undisclosed recipients:;',
  );
  assert.equal(list.length, 4);
  assert.deepEqual(recipientIdentity(list[0]), { name: 'Doe, John', email: 'john@example.test' });
  assert.deepEqual(recipientIdentity(list[1]), { name: '张 "小" 三, 经理', email: 'zhang@example.test' });
  assert.deepEqual(recipientIdentity(list[2]), { name: '', email: 'a@example.test' });
  assert.deepEqual(recipientIdentity(list[3]), { name: '', email: 'b@example.test' });
});

test('single reply excludes own address and aliases before picking recipient, and allows self-reply fallback', () => {
  assert.deepEqual(
    replyRecipients(
      {
        direction: 'outgoing',
        to: 'alias@example.test, client@example.test',
      },
      'me@example.test',
      { replyAll: false, ownAliases: ['alias@example.test'] },
    ),
    { to: 'client@example.test', cc: '' },
  );
  assert.deepEqual(
    replyRecipients(
      {
        direction: 'incoming',
        fromEmail: 'me@example.test',
        to: 'me@example.test',
      },
      'me@example.test',
      { replyAll: false },
    ),
    { to: 'me@example.test', cc: '' },
  );
  assert.deepEqual(
    replyRecipients(
      {
        direction: 'outgoing',
        to: 'me@example.test',
        cc: 'ext1@example.test, ext2@example.test',
      },
      'me@example.test',
      { replyAll: true },
    ),
    { to: 'ext1@example.test', cc: 'ext2@example.test' },
  );
  const folded = mailRecipients('"Folded,\r\n Name" <folded@example.test>, Foo: bar@example.test');
  assert.equal(folded.length, 2);
});
