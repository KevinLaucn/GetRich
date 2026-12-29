import assert from 'node:assert/strict';
import test from 'node:test';
import {
  contactBatches,
  contactIdentityKey,
  contactIdentityToken,
  linkExampleContact,
  linkExampleIdentities,
  matchingContacts,
  saveExampleNote,
  updateExampleIdentity,
} from '../../app/frontend/src/services/contact-identity.ts';
import { crmStorageKey, readCRM } from '../../app/frontend/src/services/crm-browser-store.ts';
import { listDemoContactConversations } from '../../app/frontend/src/services/mock/contact-conversations.ts';
import { withContactExample } from '../../app/frontend/src/services/mock/contact-directory.ts';

test('CRM and the side panel use scoped, opaque participant keys and bounded batches', () => {
  const peer = { channel: 'instagram', contact: ' Peer-A ', identityScope: 'meta', integrationAccountId: 'a' };
  const key = contactIdentityKey(peer);
  assert.deepEqual(key, {
    channel: 'instagram', externalValue: 'Peer-A', identityScope: 'meta:a', integrationAccountId: 'a',
  });
  for (const change of [{ channel: 'facebook' }, { identityScope: 'zernio' }, { integrationAccountId: 'b' }, { contact: 'peer-a' }]) {
    assert.notEqual(contactIdentityToken(key), contactIdentityToken(contactIdentityKey({ ...peer, ...change })));
  }
  const keys = Array.from({ length: 100 }, (_, i) => contactIdentityKey({ ...peer, contact: String(i) }));
  const batches = contactBatches([key, ...keys, key, contactIdentityKey({ channel: 'web' })]);
  assert.deepEqual(batches.map((items) => items.length), [100, 1]);
  assert.deepEqual(batches, contactBatches([...keys.reverse(), key]));
});

test('global avatars fall back from manual to authorized provider to initials', async () => {
  const { resolveContactAvatar, sanitizeAvatarUrl } = await import('../../app/frontend/src/components/common/contact-avatar.ts');
  const manualAvatarUrl = '/avatar/manual';
  const providerAvatarUrl = 'https://cdn.example.test/picture';
  const input = { manualAvatarUrl, providerAvatarUrl, displayName: 'Ada Li' };
  const failures = {};
  assert.equal(resolveContactAvatar(input).avatarUrl, manualAvatarUrl);
  failures[manualAvatarUrl] = true;
  assert.equal(resolveContactAvatar(input, failures).avatarUrl, providerAvatarUrl);
  failures[providerAvatarUrl] = true;
  assert.deepEqual(resolveContactAvatar(input, failures), { avatarUrl: undefined, initials: 'AL' });
  for (const url of ['//invalid.test', '/\\\\invalid.test', 'https://user@invalid.test', 'https://invalid.test/?ACCESS_TOKEN=x', '/pic?access_token=x']) {
    assert.equal(sanitizeAvatarUrl(url), undefined);
  }
});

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
  assert.equal(readCRM().contacts[0].contact, mail.externalValue);
  updateExampleIdentity(record.id, email.id, 'remove');
  assert.equal(matchingContacts(readCRM().contacts, mail).length, 0);
  assert.equal(readCRM().contacts[0].contact, identity.externalValue);
  assert.equal(readCRM().contacts[0].identities[0].isPrimary, true);
  linkExampleContact({ ...mail, isPrimary: true }, '', record.id);
  assert.equal(readCRM().contacts[0].contact, mail.externalValue);
  assert.deepEqual([...written], ['fcj-crm-v1']);
});

test('explicitly link several sample peers in one write, preserve the anchor and reject conflicting records', (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let writes = 0;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { setItem: () => { writes++; } },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  const anchor = { channel: 'email', externalValue: 'preview@example.test' };
  const instagram = { channel: 'instagram', externalValue: 'preview.ins' };
  const facebook = { channel: 'facebook', externalValue: 'preview.fb' };
  const request = { anchor, name: 'Preview', add: [instagram, facebook], removeIds: [] };
  const contactId = linkExampleIdentities(request);
  const [record] = matchingContacts(readCRM().contacts, instagram);
  assert.equal(record.isChannelProfile, true);
  assert.equal(record.id, contactId);
  assert.equal(matchingContacts(readCRM().contacts, facebook)[0].id, contactId);
  assert.throws(() => linkExampleIdentities({ ...request, contactId, add: [studio.identities[0]] }), /identity_conflict/);
  assert.throws(() => linkExampleIdentities({ ...request, contactId, add: [], removeIds: [record.identities[0].id] }), /identity_conflict/);
  assert.equal(writes, 1);
  linkExampleIdentities({ ...request, contactId, add: [], removeIds: [record.identities[1].id] });
  assert.equal(matchingContacts(readCRM().contacts, instagram).length, 0);
  assert.equal(matchingContacts(readCRM().contacts, anchor)[0].id, contactId);
  assert.equal(writes, 2);
});
