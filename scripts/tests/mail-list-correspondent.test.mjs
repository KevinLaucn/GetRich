import assert from 'node:assert/strict';
import test from 'node:test';
import { mailListCorrespondent } from '../../app/frontend/src/features/mail/mail-list-correspondent.ts';

const me = { name: '我的邮箱', email: 'self@example.com' };
const alias = { name: '团队', email: ' TEAM@EXAMPLE.COM ' };
const customer = { name: '客户', email: 'customer@example.com' };
const other = { name: '', email: 'other@example.com' };
const format = (from, to, participants = [me, customer]) => mailListCorrespondent(
  { representativeFrom: from, representativeTo: to, participants },
  me.email,
  ['team@example.com'],
);

test('uses the representative incoming mail, not participant order', () => {
  assert.equal(format([customer], [alias], [other, me, customer]).label, '客户 → 我');
  assert.match(format([customer], [me]).title, /customer@example.com/);
});

test('outgoing shows the first distinct external recipient, excluding own aliases', () => {
  assert.equal(format([alias], [me, customer, { ...customer, email: 'CUSTOMER@example.com' }, other]).label, '我 → 客户 +1');
  assert.equal(format([me], [other]).label, '我 → other@example.com');
});

test('unknown direction, mixed headers and self-addressed mail do not invent roles', () => {
  assert.equal(format(undefined, undefined).label, '客户');
  assert.equal(format([customer], []).label, '客户');
  assert.equal(format([customer, me], [me]).label, '客户');
  assert.equal(format([me], [alias], [me, alias]).label, '自己');
  assert.equal(format(undefined, undefined, []).label, '—');
});
