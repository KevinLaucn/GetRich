import assert from 'node:assert/strict';
import test from 'node:test';
import { mailThreadPath } from '../../app/contracts/navigation/page-paths.mjs';
import { mailExternalContacts } from '../../app/frontend/src/features/mail/mail-list-correspondent.ts';
import {
  demoThreadRouteId,
  extractThreadParticipants,
  indexMailThreads,
  readMailThread,
} from '../../app/frontend/src/features/mail/mail-threads.ts';
import { listDemoContactMail } from '../../app/frontend/src/services/mock/contact-mail.ts';
import { demoMailStorageKey, mailSeed } from '../../app/frontend/src/services/mock/mail-fixtures.ts';

const address = 'chnprint@studio.example';
const studio = 'studio@huayin.example';

test('contact history shows one navigable row per thread and counts reader messages', () => {
  const rows = mailSeed();
  const index = indexMailThreads(rows);
  const page = listDemoContactMail([address.toUpperCase(), address]);
  assert.equal(page.totalCount, 3);
  assert.deepEqual(page.threads.map(({ thread }) => [thread.subject, thread.count]), [
    ['Re: 纸张', 3],
    ['Re: 画册打样', 2],
    ['Re: 装订方式确认', 3],
  ]);
  for (const { thread } of page.threads) {
    assert.equal(mailThreadPath(thread.id), '/app/mail?thread=' + thread.id);
    const target = rows.find((row) => demoThreadRouteId(row) === thread.id);
    assert.ok(target);
    const members = readMailThread(index, target);
    assert.equal(members.length, thread.count);
    assert.equal(members.at(-1).name, thread.subject);
    const people = extractThreadParticipants(members, studio).filter(({ isOwn }) => !isOwn);
    assert.deepEqual(people.map(({ email, name }) => [email, name]), [[address, 'ChnPrint Studio']]);
  }
});

test('demo history pages, filters, and matches exact participants without guessing from names', () => {
  const first = listDemoContactMail([address], { limit: 2 });
  const next = listDemoContactMail([address], { limit: 2, cursor: first.nextCursor });
  assert.equal(first.totalCount, 3);
  assert.equal(first.threads.length, 2);
  assert.equal(next.totalCount, 3);
  assert.equal(next.threads.length, 1);
  assert.equal(next.nextCursor, null);
  assert.equal(new Set([...first.threads, ...next.threads].map(({ thread }) => thread.id)).size, 3);
  assert.equal(listDemoContactMail([address], { accountId: 'other' }).totalCount, 0);
  assert.equal(listDemoContactMail([address], { search: '纸样' }).totalCount, 1);
  assert.equal(listDemoContactMail(['ChnPrint Studio', 'x' + address]).totalCount, 0);
  assert.equal(listDemoContactMail(['proofs@oliveandoak.example']).threads[0].thread.count, 4);
});

test('read the same local demo replies, excluding unsent drafts and quarantined folders', (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const template = mailSeed().findLast((message) => message.threadId === 'chnprint-paper');
  const rows = ['草稿', '定时发送', '垃圾邮件', '废纸篓', '已发送'].map((folder, index) => ({
    ...template,
    folder,
    id: 'demo-reply-' + index,
    direction: 'outgoing',
    fromEmail: studio,
    to: '"ChnPrint, Studio" <' + address + '>',
    clock: '19:30',
    name: 'Re: 新报价',
  }));
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (key) => key === demoMailStorageKey ? JSON.stringify(rows) : null },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  const page = listDemoContactMail([address]);
  assert.equal(page.totalCount, 3);
  assert.equal(page.threads[0].thread.count, 4);
  assert.equal(page.threads[0].thread.subject, 'Re: 新报价');
});

test('live thread contact selection excludes our mailbox and aliases, pairing each photo with its own address', () => {
  const alias = 'sales@huayin.example';
  const external = { name: 'ChnPrint Studio', email: address };
  const copy = 'copy@studio.example';
  const recipients = mailExternalContacts([
    { email: alias.toUpperCase() }, { email: studio }, external, { email: copy },
    { email: address.toUpperCase() }, { email: '' },
  ], studio, [alias], { [address]: 'avatar' });
  assert.deepEqual(recipients, [
    { ...external, avatarUrl: 'avatar' },
    { name: copy, email: copy, avatarUrl: undefined },
  ]);
});
