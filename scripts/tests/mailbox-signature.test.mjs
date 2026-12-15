import assert from 'node:assert/strict';
import test from 'node:test';
import { createNylasMailApi } from '../../app/backend/legacy-node/src/modules/integrations/nylas-mail-api.mjs';

test('mailbox signatures are separately writable and only exposed to enabled composers', async () => {
  const grants = [
    { id: 'g-a', email: 'first@example.test', signatureHtml: '' },
    { id: 'g-b', email: 'second@example.test', signatureHtml: '<p>Existing</p>' },
  ];
  const store = {
    read: async () => ({ applicationId: 'fixture', revision: 'v1', accounts: grants }),
    setMailboxSignature: async (key, value) => {
      const account = grants.find(({ id }) => id === key);
      account.signatureHtml = value;
      return value;
    },
  };
  const create = (writeEnabled) =>
    createNylasMailApi({ store, now: Date.now, writeEnabled, client: {} });
  const read = create(true);
  const call = (reader, path, params, input) =>
    reader('/mail/' + path, new URLSearchParams(params), input);
  const accounts = (await call(read, 'accounts')).accounts;
  assert.equal(accounts[0].canSetSignature, true);
  assert.equal(accounts[0].signatureHtml, '');
  assert.equal(accounts[1].signatureHtml, '<p>Existing</p>');
  const update = (id, signatureHtml, handler = read) =>
    call(handler, 'signature', { account: id }, { signatureHtml });
  await assert.rejects(update(accounts[0].id, '\u0000bad'), { code: 'invalid_mail_signature' });
  await assert.rejects(update(accounts[0].id, '签'.repeat(1400)), { code: 'invalid_mail_signature' });
  await assert.rejects(update('1'.repeat(64), 'Other'), { code: 'mail_cursor_expired' });
  assert.deepEqual(await update(accounts[0].id, '  <p>签名</p>  '), { signatureHtml: '<p>签名</p>' });
  assert.equal((await call(read, 'accounts')).accounts[1].signatureHtml, '<p>Existing</p>');
  const viewer = create(false);
  const viewerAccount = (await call(viewer, 'accounts')).accounts[0];
  assert.equal(viewerAccount.canSetSignature, undefined);
  assert.equal(viewerAccount.signatureHtml, undefined);
  await assert.rejects(update(viewerAccount.id, 'Wrong', viewer), { code: 'mail_write_disabled' });
  assert.deepEqual(await update(accounts[0].id, ''), { signatureHtml: '' });
});
