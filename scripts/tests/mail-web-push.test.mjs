import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
import { createMailWebPush, validateSubscription, pushQuietHours } from '../../app/backend/legacy-node/src/modules/notifications/mail-web-push.mjs';

const point = createECDH('prime256v1');
point.generateKeys();
const subscription = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/synthetic',
  keys: { p256dh: point.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
};

test('push destinations are restricted and generated delivery is encrypted', () => {
  for (const endpoint of ['http://fcm.googleapis.com/fcm/send/x', 'https://fcm.googleapis.com.evil.test/x',
    'https://fcm.googleapis.com@evil.test/x', 'https://fcm.googleapis.com:8443/x', 'https://127.0.0.1/x']) {
    assert.equal(validateSubscription({ ...subscription, endpoint }), null);
  }
  assert.deepEqual(validateSubscription(subscription), subscription);
  assert.equal(validateSubscription({ ...subscription, keys:{ ...subscription.keys, auth:'x' } }), null);
  const { headers, body } = generateRequestDetails(subscription, '{"body":"fixture private mail"}', {
    vapidDetails: { ...generateVAPIDKeys(), subject: 'mailto:fixture@example.test' }, TTL: 300,
  });
  assert.equal(headers['Content-Encoding'], 'aes128gcm');
  assert.match(headers.Authorization, /^vapid /);
  assert.equal(body.includes('fixture private mail'), false);
});

test('background mail delivery respects device timezone, retries transient errors and expires gone endpoints', async () => {
  const threadId = 'a177aed5-3618-46d7-8ab1-80bf3fe33368';
  const job = { ws:'ws', message_id:'message', thread_id:threadId, device:'device',
    encrypted_subscription:JSON.stringify(subscription), time_zone:'Asia/Shanghai',
    quiet_start:'22:00', quiet_end:'08:00', quiet:true };
  const time = new Date('2026-12-14T00:00:00Z');
  assert.equal(pushQuietHours(job, new Date('2026-12-13T20:00:00Z')), true);
  assert.equal(pushQuietHours(job, time), false);
  const finishes = [];
  const payloads = [];
  let statusCode;
  let foregroundReady = true;
  const foregroundEvents = [];
  const push = createMailWebPush({
    now: () => time.getTime(),
    crypto: { decrypt: (val) => val },
    vapid: {},
    foreground:{offer: async (_, value) => { foregroundEvents.push(value); return foregroundReady; }},
    pool: { async query(sql, args) {
      if (sql.includes('scopes')) return {rows:[{scope:'fixture-account'}]};
      if (sql.includes('claim')) {
        assert.deepEqual(args.slice(0,5), ['app','us','grant','fixture-account','inbox']);
        return {rows:[job]};
      }
      if (sql.includes('finish')) finishes.push(args.at(-1));
      return {rows:[]};
    } },
    send: async (_, payload) => {
      payloads.push(JSON.parse(payload));
      if (statusCode) throw Object.assign(new Error(), {statusCode});
    },
  });
  const source = {
    list: async () => ({
      settings:{ applicationId:'app', region:'us' },
      accounts:[{id:'grant',localId:'fixture-account'}, {id:'other-grant',localId:'excluded'}],
    }),
    inbox: async (_, account) => { assert.equal(account.id,'grant'); return 'inbox'; },
  };
  await push.run(source);
  assert.equal(payloads.length,0);
  assert.equal(foregroundEvents[0].title,'收到新邮件');
  foregroundReady = false;
  await push.run(source);
  // Hidden metadata must never reach the push service even if an upstream layer provides it.
  Object.assign(job,{ preview:false,sender:'Must not leak',subject:'Must not leak',snippet:'Must not leak' });
  await push.run(source);
  Object.assign(job,{ preview:true,sender:'Fixture customer',subject:' New order ',snippet:'Ready for\nproof.' });
  statusCode=503; await push.run(source);
  statusCode=410; await push.run(source);
  assert.deepEqual(finishes,['sent','sent','sent','retry','gone']);
  assert.equal(payloads[0].path, '/app/mail?thread='+threadId);
  assert.equal(payloads[0].title,'收到新邮件');
  assert.equal(payloads[0].body,'您有一封新邮件。');
  assert.ok(!JSON.stringify(payloads[0]).includes(subscription.endpoint));
  assert.equal(payloads[1].body,'您有一封新邮件。');
  assert.equal(payloads[1].title,'收到新邮件');
  assert.equal(payloads[2].title,'Fixture customer');
  assert.equal(payloads[2].body,'New order\nReady for proof.');
});

test('worker delivery works without a page and notification clicks stay on same-origin thread routes', async () => {
  const events = {};
  const shown = [];
  const opened = [];
  const receipts = [];
  let tabs = [];
  const self = {
    addEventListener: (name, callback) => { events[name] = callback; },
    location: { origin:'http://localhost:4178' },
    registration: { showNotification: async (...args) => { shown.push(args); } },
    clients: { matchAll: async () => tabs, openWindow: async (path) => { opened.push(path); } },
  };
  vm.runInNewContext(await readFile(new URL('../../app/frontend/public/mail-push-sw.js', import.meta.url),'utf8'), { self, URL });
  let pending;
  const waitUntil = (work) => { pending=work; };
  const path = '/app/mail?thread=a177aed5-3618-46d7-8ab1-80bf3fe33368';
  events.push({ data:{ json:() => ({title:'Fixture',path}) },waitUntil }); await pending;
  assert.equal(shown[0][1].data.path,path);
  const receipt = {url:'http://localhost:4178/app/settings/notifications',postMessage: (message) => receipts.push(message)};
  tabs = [receipt, {...receipt,url:'http://elsewhere.test/app/settings/notifications'}];
  const testId = '0d63e8c0-d153-40ac-a3c0-43a85d28c7ff';
  events.push({ data:{ json:() => ({title:'Test',testId}) },waitUntil }); await pending;
  assert.equal(shown[1][1].renotify,true);
  assert.deepEqual(JSON.parse(JSON.stringify(receipts)),[{type:'mail-push-test-result',testId,outcome:'displayed'}]);
  self.registration.showNotification = async () => { throw Error('Permission'); };
  events.push({ data:{ json:() => ({title:'Test',testId}) },waitUntil }); await pending;
  assert.equal(receipts[1].outcome,'display_failed');

  events.notificationclick({ notification:{close(){}, data:shown[0][1].data},waitUntil }); await pending;
  events.notificationclick({ notification:{close(){}, data:{path:'//outside.example.test/'}},waitUntil }); await pending;
  assert.deepEqual(opened,['http://localhost:4178'+path,'http://localhost:4178/app/mail']);
});

test('foreground receipts stop the system push, missing receipts fall back and another session cannot acknowledge', async () => {
  const { EventEmitter } = await import('node:events');
  const { createMailForeground } = await import('../../app/backend/legacy-node/src/modules/notifications/mail-foreground.mjs');
  const router = createMailForeground({ wait: 40 });
  const response = new EventEmitter();
  const messages = [];
  response.writeHead = (status, headers) => {
    assert.equal(status,200);
    assert.match(headers['Content-Type'],/text\/event-stream/);
  };
  response.write = (value) => {
    const match = value.match(/\ndata: (.*)\n/);
    if (match) messages.push(JSON.parse(match[1]));
  };
  response.end = () => { response.writableEnded = true; };
  router.connect('device','session',response,()=>true);
  const notice = (id) => ({ id, account: 'fixture-account', title: '新邮件', subtitle: '', description: '测试', path: '/app/mail' });
  const first = router.offer('device',notice('mail-1'));
  assert.equal(messages[0].id,'mail-1');
  assert.equal(router.acknowledge('device','another-session',messages[0].receipt),false);
  assert.equal(router.acknowledge('device','session',messages[0].receipt),true);
  assert.equal(await first,true);
  assert.equal(await router.offer('device',notice('mail-2')),false);
  assert.equal(router.acknowledge('device','session',messages[1].receipt),false);
  const third = router.offer('device',notice('mail-3'));
  response.emit('close');
  assert.equal(await third,false);
  assert.equal(await router.offer('device',notice('mail-4')),false);
});

test('a system test previews the latest scoped message, not a fixed placeholder', async () => {
  const device = 'f30d0268-8d4e-4f93-8172-2ad3fc983dba';
  const threadId = 'a177aed5-3618-46d7-8ab1-80bf3fe33368';
  const payloads = [];
  const push = createMailWebPush({
    pool:{async query(sql){
      return {rows:sql.includes('read_my_local_mail_push') ?
        [{id:device,time_zone:'Asia/Shanghai',encrypted_subscription:JSON.stringify(subscription)}] : []};
    }},
    crypto:{decrypt: value=>value},
    vapid:{},
    send: async (_, data) => payloads.push(JSON.parse(data)),
  });
  let hasMail = true;
  push.start({ latest: async (scope) => {
    assert.equal(scope,'selected');
    return hasMail ? {sender:'Latest sender',subject:'Newest subject',snippet:'Short summary',threadId} : null;
  } });
  const prefs = { browserNotificationsEnabled:true, mailNotificationScope:'selected', mailNotificationPreview:true };
  assert.equal(await push.test('owner',device,prefs,'test-marker'),'sent');
  assert.deepEqual(payloads[0],{
    title:'Latest sender', body:'Newest subject\nShort summary', path:'/app/mail?thread='+threadId,
    tag:'mail-push-test',testId:'test-marker',
  });
  assert.equal(await push.test('owner',device,{...prefs,mailNotificationPreview:false},'test-marker'),'sent');
  assert.equal(payloads[1].title,'收到新邮件');
  assert.equal(payloads[1].body,'您有一封新邮件。');
  hasMail = false;
  assert.equal(await push.test('owner',device,prefs,'test-marker'),'empty');
  assert.equal(payloads.length,2);
});
