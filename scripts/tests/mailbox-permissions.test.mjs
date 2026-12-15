import assert from 'node:assert/strict';
import test from 'node:test';
import { mailboxPermissions } from '../../app/frontend/src/features/mail/mailbox-permissions.ts';

const states = (provider, scopes, state = 'connected') =>
  Object.fromEntries(
    mailboxPermissions({ provider, scopes, state }).map((item) => [item.id, item.state]),
  );

test('Gmail maps exact receive, send and contacts scopes without guessing', () => {
  assert.deepEqual(
    states('google', [
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/contacts.readonly',
    ]),
    { receive: 'granted', send: 'missing', contacts: 'granted' },
  );
  assert.deepEqual(states('google', ['https://mail.google.com/']), {
    receive: 'granted',
    send: 'granted',
    contacts: 'missing',
  });
  assert.equal(
    states('google', ['https://www.googleapis.com/auth/gmail.metadata']).receive,
    'missing',
  );
  assert.equal(states('google', ['https://example.test/auth/gmail.send']).send, 'missing');
});

test('Nylas needs both Microsoft send and mail write scopes; unknown or expired is explicit', () => {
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
    contacts: 'expired',
  });
  assert.deepEqual(states('google', ['https://mail.google.com/'], 'unknown'), {
    receive: 'unknown',
    send: 'unknown',
    contacts: 'unknown',
  });
});
