import assert from 'node:assert/strict';
import test from 'node:test';
import { createNylasMailApi } from '../../app/backend/legacy-node/src/modules/integrations/nylas-mail-api.mjs';

test('nickname settings are mailbox-specific and send cannot override the authorized address', async () => {
  const now = 1_800_000_000_000;
  const accounts = ['a', 'b'].map((id) => ({ id, email: id + '@example.test', senderName: '' }));
  const sent = [];
  const read = createNylasMailApi({
    now: () => now,
    writeEnabled: true,
    store: {
      read: async () => ({ applicationId: 'fixture', revision: 'v1', accounts }),
      setSenderName: async (id, value) => { accounts.find((account) => account.id === id).senderName = value; return value; },
    },
    client: { sendMessage: async (_settings, grant, payload) => {
      sent.push({ grant, payload });
      return { data: { id: 'provider-message' } };
    } },
  });
  const call = (path, params, input) => read('/mail/' + path, new URLSearchParams(params), input);
  const [a, b] = (await call('accounts')).accounts;
  assert.ok(a.canSetSenderName);
  await assert.rejects(call('sender-name', { account: a.id }, { name: 'A\nB' }), { code: 'invalid_sender_name' });
  await call('sender-name', { account: a.id }, { name: '  印刷工作室  ' });
  const next = (await call('accounts')).accounts;
  assert.deepEqual(next.map(({ senderName }) => senderName), ['印刷工作室', '']);
  const draft = { kind: 'new', body: '<p>Fixture</p>', subject: 'Fixture',
    requestKey: now + '.ad4190bd-efc2-44d9-9ab1-728715ec30bc', to: [{email: 'test@example.test'}],
    from: [{email: 'unexpected@example.test', name: 'Unexpected'}],
  };
  await call('send', { account: a.id }, draft);
  await call('send', { account: b.id }, draft);
  assert.deepEqual(sent[0].payload.from, [{ email: 'a@example.test', name: '印刷工作室' }]);
  assert.equal(sent[1].payload.from, undefined);
  await call('sender-name', { account: a.id }, { name: '' });
  assert.equal((await call('accounts')).accounts[0].senderName, '');
});
