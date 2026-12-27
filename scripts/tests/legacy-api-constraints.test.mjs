import assert from 'node:assert/strict';
import test from 'node:test';
import { requestApi } from '../../app/frontend/src/services/http-client.ts';

const account = 'a'.repeat(64);
const mail = {
  kind: 'new', subject: 'Inquiry', body: '<p>Hello</p>',
  requestKey: '12345678-1234-4234-8234-123456789abc',
  to: [{ email: 'customer@example.test' }],
};

test('generated API dispatch retains login normalization, not password normalization', async (t) => {
  const session = { email: 'owner@example.test', isSuperAdmin: true };
  const call = t.mock.method(globalThis, 'fetch', async (request) => {
    assert.equal(new URL(request.url).pathname, '/api/account/login');
    assert.deepEqual(await request.json(), {email: session.email, password: ' secret '});
    return Response.json(session);
  });
  const result = await requestApi('accountLogin', {payload: {email: ' Owner@Example.Test ', password: ' secret '}});
  assert.deepEqual(result.data, session);
  for (const payload of [
    {email: 'owner@example.test', password: ''},
    {email: 'owner@example.test', password: 'x'.repeat(129)},
    {email: 'owner example@test', password: 'x'},
    {email: 'owner@example.test', password: 'x', unexpected: true},
  ]) {
    await assert.rejects(requestApi('accountLogin', {payload}), {code: 'invalid_request'});
  }
  assert.equal(call.mock.callCount(), 1);
});

test('generated plus non-structural compatibility validation rejects invalid preference PATCH and mail-send bodies before the request', async (t) => {
  const call = t.mock.method(globalThis, 'fetch', async () => assert.fail('invalid request reached transport'));
  for (const payload of [
    {}, { quietHoursStart: null }, { quietHoursStart: '24:00' }, { quietHoursEnd: '9:00' },
    { mailUndoSendSeconds: 4 }, { mailUndoSendSeconds: 31 }, { mailNotificationScope: '   ' },
    { mailDefaultSendAccount: 'x'.repeat(129) },
    { mailBlockedSenders: [{ email: 'not-an-email' }] },
    { mailBlockedSenders: Array.from({length: 501}, () => ({email:'test@example.test'})) },
  ]) {
    await assert.rejects(requestApi('preferencesUpdate', {payload}), {code:'invalid_request'});
  }
  for (const payload of [
    {...mail, to: []},
    {...mail, to: Array.from({length: 51}, () => ({email: 'a@example.test'}))},
    {...mail, to: [{email: 'a'.repeat(321)}]},
    {...mail, to: [{email: 'customer@example.test', name: 'x'.repeat(401)}]},
    {...mail, subject:'x'.repeat(999)}, {...mail, body:''}, {...mail, delaySeconds:31},
    {...mail, message:'not-an-id'}, {...mail, thread:'not-a-thread'},
    {...mail, draft:{mailbox:account,localId:'12345678-1234-4234-8234-123456789abc',id:'draft-id'}},
    {...mail, draft:{mailbox:account,localId:'12345678-1234-4234-8234-123456789abc',revision:'a'.repeat(64)}},
    {...mail, files:Array.from({length:41},()=>({filename:'attachment',content:'a'}))},
  ]) {
    await assert.rejects(requestApi('mailSend', {query:{account},payload}), {code:'invalid_mail_input'});
  }
  assert.equal(call.mock.callCount(), 0);
});

test('status-specific notification replies and legacy mail outcomes remain validated', async (t) => {
  const testId = '12345678-1234-4234-8234-123456789abc';
  let status = 200;
  let payload = {result: 'sent'};
  t.mock.method(globalThis, 'fetch', async () => Response.json(payload, {status}));
  assert.deepEqual((await requestApi('pushTest', {payload:{testId}})).data, payload);
  status = 503; payload = {result:'retry'};
  const retry = await requestApi('pushTest', {payload:{testId}});
  assert.equal(retry.response.status, 503);
  assert.deepEqual(retry.data, payload);
  status = 200; payload = {result:'retry'};
  await assert.rejects(requestApi('pushTest', {payload:{testId}}), {code:'invalid_response'});
  payload = {archived:false};
  await assert.rejects(requestApi('mailArchive', {query:{account},payload:{thread:'b'.repeat(64)}}), {code:'invalid_response'});
  payload = {restored:true,trashed:true};
  await assert.rejects(requestApi('mailTrash', {query:{account},payload:{thread:'b'.repeat(64)}}), {code:'invalid_response'});
});
