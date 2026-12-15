import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveMailBlockSender } from '../../app/frontend/src/features/mail/mail-block-sender.ts';

const own = 'own@example.test';
const recipient = 'recipient@example.test';
const alias = 'alias@example.test';
const author = 'actual@example.test';
const mailbox = (email, name = email) => ({ email, name });

test('block sender is selected from the newest single external From, not thread participants or recipients', () => {
  const thread = [
    { timestamp: 20, from: [mailbox(own)], to: [mailbox(recipient)] },
    { timestamp: 40, from: [mailbox(alias)], cc: [mailbox(recipient)] },
    { timestamp: 5, from: [mailbox('older@example.test')] },
    {
      timestamp: 10,
      from: [mailbox(' ACTUAL@EXAMPLE.TEST ', ' Actual Sender ')],
      replyTo: [mailbox(recipient)],
      participants: [mailbox(recipient)],
    },
  ];
  assert.deepEqual(resolveMailBlockSender(thread, own, [' ALIAS@example.test ']), {
    email: author,
    name: 'Actual Sender',
  });
});

test('no sender for self-only, missing, ambiguous, or malformed From; no Reply-To or participant fallback', () => {
  assert.equal(
    resolveMailBlockSender(
      [
        { from: [mailbox(own)], to: [mailbox(recipient)] },
        { from: 'display-only name', email: recipient, participants: [mailbox(recipient)] },
        { from: [mailbox(author), mailbox(recipient)] },
        { from: [{ email: 'name <actual@example.test>' }], bcc: [mailbox(recipient)] },
        { draft: true, from: [mailbox(author)] },
        { from: [], replyTo: [mailbox(author)] },
      ],
      own,
    ),
    null,
  );
  assert.equal(resolveMailBlockSender([{ from: [mailbox(author)] }], ''), null);
});

test('a newer missing, malformed, or ambiguous From cannot silently fall back to a known older sender', () => {
  const older = { timestamp: 1, from: [mailbox(author)] };
  const outgoing = { timestamp: 3, from: [mailbox(own)] };
  for (const from of [undefined, [], [mailbox('invalid')], [mailbox(author), mailbox(recipient)]]) {
    assert.equal(resolveMailBlockSender([older, outgoing, { timestamp: 2, from }], own), null);
  }
});
