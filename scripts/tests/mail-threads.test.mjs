import assert from 'node:assert/strict';
import test from 'node:test';
import {
  groupMailRows,
  indexMailThreads,
  readMailThread,
  splitThreadCards,
  demoThreadRouteId,
} from '../../app/frontend/src/features/mail/mail-threads.ts';

const base = {
  accountId: 'one',
  threadId: 'thread',
  name: 'Proof',
  folder: '收件箱',
  date: '2026-12-12',
};
const latest = { ...base, id: 'latest', clock: '12:10' };
const earlier = { ...base, id: 'earlier', clock: '09:05', unread: true };
const sent = { ...base, id: 'sent', folder: '已发送', date: '2026-12-11' };
const deleted = { ...base, id: 'deleted', folder: '废纸篓' };
const draft = { ...base, id: 'draft', folder: '草稿' };
const other = { ...base, id: 'other-account', accountId: 'two' };
const sameSubject = { ...base, id: 'same-subject', threadId: undefined };
const data = [latest, deleted, earlier, sent, draft, other, sameSubject];

test('demo deep links identify a conversation rather than its latest message', () => {
  assert.match(demoThreadRouteId(latest), /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  assert.equal(demoThreadRouteId(latest), demoThreadRouteId(earlier));
  assert.equal(demoThreadRouteId(latest), demoThreadRouteId(sent));
  assert.notEqual(demoThreadRouteId(latest), demoThreadRouteId(other));
  assert.notEqual(demoThreadRouteId(latest), demoThreadRouteId(draft));
});

test('threads are scoped by account and explicit id, with chronological messages', () => {
  const index = indexMailThreads(data);
  assert.deepEqual(
    readMailThread(index, latest).map((x) => x.id),
    ['sent', 'earlier', 'latest'],
  );
  assert.deepEqual(
    readMailThread(index, deleted).map((x) => x.id),
    ['deleted'],
  );
  for (const message of [draft, other, sameSubject])
    assert.deepEqual(readMailThread(index, message), [message]);
});

test('one row per thread keeps actions scoped to visible matching messages', () => {
  const index = indexMailThreads(data);
  const rows = groupMailRows(index, [earlier, latest, other, sameSubject]);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].mail.id, 'latest');
  assert.equal(rows[0].count, 3);
  assert.equal(rows[0].unread, true);
  assert.deepEqual(rows[0].ids, ['earlier', 'latest']);
});

test('long threads keep the first and last two cards and fold only the middle', () => {
  const cards = Array.from({ length: 9 }, (_, index) => ({ id: String(index) }));
  const opened = new Set(cards.map(({ id }) => id));
  assert.deepEqual(splitThreadCards(cards, opened), {
    first: cards.slice(0, 1),
    middle: cards.slice(1, 7),
    last: cards.slice(7),
  });
  assert.deepEqual(splitThreadCards(cards.slice(0, 3), opened).middle, []);
  assert.deepEqual(splitThreadCards(cards.slice(0, 4), opened).middle, [cards[1]]);
  const arrival = { id: 'new' };
  assert.deepEqual(splitThreadCards([...cards, arrival], opened).last, [
    ...cards.slice(7),
    arrival,
  ]);
  assert.deepEqual(splitThreadCards([arrival], opened), { first: [arrival], middle: [], last: [] });
});
