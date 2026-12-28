import assert from 'node:assert/strict';
import test from 'node:test';
import {
  linkExampleContact,
  matchingContacts,
  saveExampleNote,
  updateExampleIdentity,
} from '../../app/frontend/src/services/contact-identity.ts';
import { crmStorageKey, readCRM } from '../../app/frontend/src/services/crm-browser-store.ts';
import { listDemoContactConversations } from '../../app/frontend/src/services/mock/contact-conversations.ts';
import { withContactExample } from '../../app/frontend/src/services/mock/contact-directory.ts';

const studio = readCRM().contacts.find((item) => item.id === 'demo-chnprint');

test('the sample directory links five accounts to one contact without merging by name', () => {
  assert.equal(studio.identities.length, 5);
  for (const identity of studio.identities) {
    const unrelated = { ...studio, id: 'same-name', contact: '', identities: [] };
    assert.deepEqual(matchingContacts([studio, unrelated], identity), [studio]);
  }
  const events = listDemoContactConversations(studio);
  assert.deepEqual(events.map((item) => item.targetId).sort(), [
    'LT-008',
    'LT-IG-03',
    'LT-WA-01',
    'LT-WX-03',
  ]);
  assert.ok(events.every((item) => Number.isFinite(Date.parse(item.occurredAt))));
  assert.equal(withContactExample(readCRM()), readCRM());
  assert.equal(readCRM(crmStorageKey({ dataSource: 'live' }, 'a@example.test')).contacts.length, 0);
  assert.equal(readCRM(crmStorageKey({ dataSource: 'empty' }, '')).contacts.length, 0);
});

test('mail lookup preserves conflicts, platform identifiers are scoped and case-sensitive', () => {
  assert.equal(
    matchingContacts([studio, { ...studio, id: 'second' }], {
      channel: 'email',
      externalValue: ' CHNPRINT@STUDIO.EXAMPLE ',
    }).length,
    2,
  );
  assert.deepEqual(
    matchingContacts([studio], {
      channel: 'whatsapp',
      externalValue: '+1 202-555-0142',
    }),
    [studio],
  );
  const peer = {
    channel: 'whatsapp',
    externalValue: 'Peer123',
    identityScope: 'zernio:one',
    integrationAccountId: 'one',
  };
  const record = { ...studio, identities: [peer] };
  assert.equal(matchingContacts([record], peer).length, 1);
  for (const diff of [
    { externalValue: 'peer123' },
    { identityScope: '' },
    { integrationAccountId: 'two' },
  ]) {
    assert.equal(matchingContacts([record], { ...peer, ...diff }).length, 0);
  }
});

test('sample notes, linking and removal affect only the demo contact directory', (t) => {
  const written = new Set();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { setItem: (key) => written.add(key) },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  const identity = { channel: 'instagram', externalValue: 'lena.studio' };
  linkExampleContact(identity, 'Lena');
  const [record] = matchingContacts(readCRM().contacts, identity);
  assert.equal(record.name, 'Lena');
  assert.throws(() => linkExampleContact(identity, '', studio.id), /identity_conflict/);
  saveExampleNote(record, 'Sample');
  assert.throws(() => saveExampleNote(record, 'Stale'), /contact_changed/);
  const mail = { channel: 'email', externalValue: 'lena@example.test' };
  linkExampleContact(mail, '', record.id);
  const [linked] = matchingContacts(readCRM().contacts, mail);
  assert.equal(linked.note, 'Sample');
  assert.equal(linked.id, record.id);
  const email = linked.identities.find((item) => item.channel === 'email');
  updateExampleIdentity(record.id, email.id, 'primary');
  assert.equal(readCRM().contacts[0].identities.find((i) => i.isPrimary).id, email.id);
  updateExampleIdentity(record.id, email.id, 'remove');
  assert.equal(matchingContacts(readCRM().contacts, mail).length, 0);
  assert.equal(readCRM().contacts[0].identities[0].isPrimary, true);
  assert.deepEqual([...written], ['fcj-crm-v1']);
});
