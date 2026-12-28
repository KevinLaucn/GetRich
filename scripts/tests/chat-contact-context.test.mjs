import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chatContactIdentity,
  publicVisitLocation,
} from '../../app/frontend/src/services/chat/contact-context.ts';
import {
  exampleChatVisitorSession,
  loadExampleConversations,
} from '../../app/frontend/src/services/chat-example-store.ts';

test('contact lookup uses stable participants and keeps provider and inbox scopes separate', () => {
  const connection = { provider: 'zernio', channel: 'instagram', connectionId: 'inbox-1' };
  const conversation = { connection, id: 'thread', participantUsername: '@name' };
  assert.deepEqual(chatContactIdentity(conversation), {});
  assert.deepEqual(chatContactIdentity({ ...conversation, participantId: ' ' }), {});
  assert.deepEqual(chatContactIdentity({ id: 'thread', participantId: 'peer' }), {});
  assert.deepEqual(
    chatContactIdentity({ id: 'thread', accountId: 'account', participantId: 'peer' }),
    { contact: 'peer', identityScope: 'zernio-legacy', integrationAccountId: 'account' },
  );
  const linked = chatContactIdentity({ ...conversation, participantId: 'peer' });
  assert.deepEqual(linked, {
    contact: 'peer',
    identityScope: 'zernio',
    integrationAccountId: 'inbox-1',
  });
  assert.notDeepEqual(
    chatContactIdentity({
      ...conversation,
      participantId: 'peer',
      connection: { ...connection, connectionId: 'inbox-2' },
    }),
    linked,
  );
  assert.deepEqual(
    chatContactIdentity({ id: 'peer', connection: { ...connection, provider: 'meta' } }),
    { ...linked, identityScope: 'meta' },
  );
});

test('a native website conversation can be explicitly linked without treating it as a visitor ID', () => {
  assert.deepEqual(
    chatContactIdentity({
      id: 'conversation',
      connection: { provider: 'native_website', channel: 'website', connectionId: 'inbox-1' },
    }),
    {
      contact: 'conversation',
      identityScope: 'website-conversation',
      integrationAccountId: 'inbox-1',
    },
  );
});

test('visitor locations omit credentials, private routes, query strings and fragments', () => {
  assert.deepEqual(publicVisitLocation('https://shop.example/products/paper?customer=42#details'), {
    href: 'https://shop.example/products/paper',
    pathname: '/products/paper',
  });
  for (const path of [
    '/checkout/private',
    '/account',
    '/products/email%40example.com',
    '/products/abc%2Fprivate',
  ]) {
    assert.equal(publicVisitLocation('https://shop.example' + path), null);
  }
  for (const raw of [
    'not a URL',
    'file:///products/paper',
    'https://user:password@shop.example/',
  ]) {
    assert.equal(publicVisitLocation(raw), null);
  }
});

test('demo chat offers one cross-channel contact and only its website chat has browsing history', () => {
  const records = loadExampleConversations({ getItem: () => null }).filter(
    ({ from }) => from === 'ChnPrint Studio',
  );
  assert.deepEqual(
    Object.fromEntries(records.map((row) => [row.channel, row.visitorId ?? row.handle])),
    {
      instagram: 'chnprint.studio',
      wechat: 'chnprint_demo',
      whatsapp: '+12025550142',
      web: 'visitor-chnprint',
    },
  );
  const site = records.find(({ channel }) => channel === 'web');
  const session = exampleChatVisitorSession(site);
  assert.equal(exampleChatVisitorSession({ ...site, live: true }), null);
  assert.ok(session.visits.length > 1);
  assert.equal(session.entryPage, session.visits[0].url);
  assert.ok(
    session.visits.every(
      (page, index) =>
        !index || Date.parse(page.visitedAt) >= Date.parse(session.visits[index - 1].visitedAt),
    ),
  );
  for (const row of records.filter(({ channel }) => channel !== 'web')) {
    assert.equal(exampleChatVisitorSession(row), null);
  }
});
