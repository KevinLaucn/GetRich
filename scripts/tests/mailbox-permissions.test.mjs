import assert from 'node:assert/strict';
import test from 'node:test';
import { mailboxPermissions } from '../../app/frontend/src/features/mail/mailbox-permissions.ts';

const states = (provider, scopes, state = 'connected') =>
  Object.fromEntries(
    mailboxPermissions({ provider, scopes, state }).map((item) => [item.id, item.state]),
  );

test('Gmail maps exact receive, send and settings scopes without guessing', () => {
  assert.deepEqual(
    states('google', [
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.settings.basic',
    ]),
    { receive: 'granted', send: 'missing', settings: 'granted' },
  );
  assert.deepEqual(states('google', ['https://mail.google.com/']), {
    receive: 'granted',
    send: 'granted',
    settings: 'granted',
  });
  assert.equal(
    states('google', ['https://www.googleapis.com/auth/gmail.metadata']).receive,
    'missing',
  );
  assert.equal(states('google', ['https://example.test/auth/gmail.send']).send, 'missing');
});

test('Gmail scopes, unknown or expired states are explicit', () => {
  assert.deepEqual(states('microsoft', ['Mail.Read', 'Mail.Send']), {
    receive: 'granted',
    send: 'missing',
    contacts: 'missing',
  });
  assert.deepEqual(
    states('microsoft', [
      'https://graph.microsoft.com/Mail.ReadWrite',
      'Mail.Send',
      'Contacts.Read',
    ]),
    { receive: 'granted', send: 'granted', contacts: 'granted' },
  );
  assert.deepEqual(states('imap', []), {
    receive: 'unknown',
    send: 'unknown',
    contacts: 'unknown',
  });
  assert.deepEqual(states('google', null, 'reauthorize'), {
    receive: 'expired',
    send: 'expired',
    settings: 'expired',
  });
  assert.deepEqual(states('google', ['https://mail.google.com/'], 'unknown'), {
    receive: 'unknown',
    send: 'unknown',
    settings: 'unknown',
  });
});
