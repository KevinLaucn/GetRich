import assert from 'node:assert/strict';
import test from 'node:test';
import {
  matchesMailWorkflow,
  toggleMailWorkflowLabel,
  withMailWorkflowLabels,
} from '../../app/frontend/src/features/mail/mail-workflow.ts';
import { indexMailThreads } from '../../app/frontend/src/features/mail/mail-threads.ts';
import { mailSeed } from '../../app/frontend/src/features/mail/data/mail-fixtures.ts';

const incoming = {
  id: 'in',
  threadId: 'order',
  accountId: 'studio',
  folder: '已归档',
  unread: false,
};
const outgoing = { ...incoming, id: 'out', folder: '已发送', labels: ['跟进', 'Proof'] };
const other = { ...outgoing, id: 'other', accountId: 'other' };

test('workflow views show manually marked threads including read, sent and archived messages', () => {
  assert.equal(matchesMailWorkflow(outgoing, '跟进'), true);
  assert.equal(matchesMailWorkflow({ ...incoming, labels: ['待回复'] }, '待回复'), true);
  assert.equal(matchesMailWorkflow({ ...incoming, unread: true }, '待回复'), false);
  for (const folder of ['草稿', '废纸篓', '垃圾邮件']) {
    assert.equal(matchesMailWorkflow({ ...outgoing, folder }, '跟进'), false);
  }
  assert.equal(mailSeed().find(({ id }) => id === 'YX-002').unread, false);
});

test('the thread marker can be toggled from another message without changing unrelated tags', () => {
  const rows = [incoming, outgoing, other];
  assert.deepEqual(withMailWorkflowLabels(indexMailThreads(rows), incoming).labels, ['跟进']);
  const removed = toggleMailWorkflowLabel(rows, incoming.id, '跟进');
  assert.deepEqual(removed[1].labels, ['Proof']);
  assert.deepEqual(removed[2].labels, ['跟进', 'Proof']);
  const added = toggleMailWorkflowLabel(removed, incoming.id, '待回复');
  assert.deepEqual(added[0].labels, ['待回复']);
  assert.equal(added[0].folder, '已归档');
});
