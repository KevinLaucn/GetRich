import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { registerHooks } from 'node:module';

const binding = 'a'.repeat(64);
async function runWorker(self, current = () => binding, policy = () => 'enabled mail chat task preview') {
  const fetch = async (path, options) => {
    assert.equal(path, '/api/account/mail-push');
    assert.equal(options.method, 'HEAD');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.credentials, 'same-origin');
    const value = current();
    return new Response(null, value
      ? {headers:{'X-GetRich-Push-Binding':value,'X-GetRich-Push-Policy':policy()}} : {status:401});
  };
  vm.runInNewContext(await readFile(new URL('../../app/frontend/public/mail-push-sw.js', import.meta.url),'utf8'), {
    self, URL, fetch, AbortSignal,
  });
}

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
  await runWorker(self);
  let pending;
  const waitUntil = (work) => { pending=work; };
  const path = '/app/mail?thread=a177aed5-3618-46d7-8ab1-80bf3fe33368';
  events.push({ data:{ json:() => ({title:'Fixture',path,binding}) },waitUntil }); await pending;
  assert.equal(shown[0][1].data.path,path);
  const receipt = {url:'http://localhost:4178/app/settings/notifications',postMessage: (message) => receipts.push(message)};
  tabs = [receipt, {...receipt,url:'http://elsewhere.test/app/settings/notifications'}];
  const testId = '0d63e8c0-d153-40ac-a3c0-43a85d28c7ff';
  events.push({ data:{ json:() => ({title:'Test',testId,binding}) },waitUntil }); await pending;
  assert.equal(shown[1][1].renotify,true);
  assert.deepEqual(JSON.parse(JSON.stringify(receipts)),[{type:'mail-push-test-result',testId,outcome:'displayed'}]);
  self.registration.showNotification = async () => { throw Error('Permission'); };
  events.push({ data:{ json:() => ({title:'Test',testId,binding}) },waitUntil }); await pending;
  assert.equal(receipts[1].outcome,'display_failed');

  events.notificationclick({ notification:{close(){}, data:shown[0][1].data},waitUntil }); await pending;
  events.notificationclick({ notification:{close(){}, data:{path:'//outside.example.test/'}},waitUntil }); await pending;
  assert.deepEqual(opened,['http://localhost:4178'+path,'http://localhost:4178/app/mail']);

  tabs = [];
  self.registration.showNotification = async (...args) => { shown.push(args); };
  const sent = '/app/mail?tab=sent';
  events.push({
    data: {json: () => ({kind:'mail', title:'邮件未发送', body:'请在邮件的发送记录中查看。', path:sent,binding})},
    waitUntil,
  });
  await pending;
  const [failureTitle, failureNotice] = shown.at(-1);
  assert.equal(failureTitle, '邮件未发送');
  assert.equal(failureNotice.body, '请在邮件的发送记录中查看。');
  assert.equal(failureNotice.data.path, sent);
  events.notificationclick({ notification:{close(){}, data:failureNotice.data},waitUntil }); await pending;
  assert.equal(opened.at(-1), 'http://localhost:4178'+sent);
  for (const [kind, title, path] of [
    ['task', '任务提醒', '/app/tasks?task=abc-123'],
    ['chat', '收到新私信', '/app/chat?conversation=acc-1:conv-1'],
  ]) {
    events.push({ data:{json:()=>({kind, path,binding})}, waitUntil });
    await pending;
    const [fallback, options] = shown.at(-1);
    assert.equal(fallback, title);
    assert.equal(options.data.path, path);
    assert.equal(options.data.kind, kind);
    assert.ok(!('icon' in options) && !('badge' in options));
    events.notificationclick({ notification:{close(){}, data:options.data}, waitUntil });
    await pending;
    assert.equal(opened.at(-1), 'http://localhost:4178'+path);
  }
});

test('a push can only open its own feature and focuses an existing matching tab', async () => {
  const origin = 'https://example.test';
  const events = {};
  const shown = [];
  const opened = [];
  const self = {
    addEventListener: (type, fn) => { events[type] = fn; }, location: { origin },
    registration: { showNotification: async (_, options) => shown.push(options.data) },
    clients: { matchAll: async () => [], openWindow: async url => opened.push(url) },
  };
  let current = binding;
  await runWorker(self, () => current);
  let pending;
  const waitUntil = p => { pending = p; };
  const path = '/app/chat?conversation=11111111-2222-3333-4444-555555555555%3Aopaque%2Fone';
  for (const [kind, route, expected] of [
    ['mail', path, '/app/mail'], ['task', '/app/mail?tab=sent', '/app/tasks'],
    ['chat','/app/settings/mail','/app/chat'], ['chat', path, path],
  ]) {
    events.push({data:{json:()=>({kind,path:route,binding})}, waitUntil});
    await pending;
    assert.equal(shown.at(-1).path, expected);
  }
  let focused = 0;
  const tab = { url: origin + path, focus: async () => { focused++; } };
  self.clients.matchAll = async () => [{url:origin+'/app/mail'},tab];
  const click = () => events.notificationclick({notification:{close(){},data:shown.at(-1)},waitUntil});
  click(); await pending;
  assert.equal(focused,1);
  assert.deepEqual(opened,[]);
  tab.focus = async () => { throw Error('Tab closed'); };
  click(); await pending;
  assert.deepEqual(opened,[origin+path]);
  current='b'.repeat(64);
  click(); await pending;
  assert.deepEqual(opened,[origin+path], 'an old click must not expose a different account’s route');
  const count = shown.length;
  events.push({data:{json:()=>({kind:'chat',path,binding})},waitUntil}); await pending;
  assert.equal(shown.length,count);
  current=null;
  click(); await pending;
  assert.equal(opened.at(-1),origin+'/app/chat');
});

test('delayed pushes respect the latest source, preview, sound and quiet preferences', async () => {
  const events = {};
  const shown = [];
  let flags = 'enabled mail';
  await runWorker({
    addEventListener: (name, handler) => { events[name] = handler; },
    registration: { showNotification: async (title, options) => shown.push([title, options.body, options.silent]) },
  }, () => binding, () => flags);
  const push = (kind) => new Promise((resolve, reject) => events.push({
    data:{json:()=>({kind, binding, title:'Sender', body:'Private'})},
    waitUntil: pending => pending.then(resolve, reject),
  }));
  await push('chat');
  await push('mail');
  flags = 'muted';
  await push('mail');
  flags = 'enabled mail preview sound';
  await push('mail');
  assert.deepEqual(shown, [['收到新邮件','您有一封新邮件。',true],['Sender','Private',false]]);
});

test('redacted mail alerts keep their category without showing stale preview text', async () => {
  const events = {};
  const shown = [];
  let current = binding;
  await runWorker({
    addEventListener: (name, handler) => { events[name] = handler; },
    registration: { showNotification: async (title, options) => shown.push([title, options.body]) },
  }, () => current, () => 'enabled mail');
  const push = (mailNotice, body = 'Private') => new Promise((resolve, reject) => events.push({
    data: { json: () => ({ kind:'mail', binding, mailNotice, title:'Sender', body }) },
    waitUntil: pending => pending.then(resolve, reject),
  }));
  await push('send_failed');
  await push('disconnected');
  await push('mutation_failed');
  await push('recovered', '已同步 12 封离线期间的新邮件。');
  await push('recovered');
  current = null;
  await push('send_failed');
  assert.deepEqual(shown, [
    ['邮件未发送','请在邮件的发送记录中查看。'],
    ['邮箱授权已断开','请到邮箱设置重新授权。'],
    ['邮件操作未全部完成','请刷新邮件并核对实际状态。'],
    ['邮件同步恢复','已同步 12 封离线期间的新邮件。'],
    ['邮件同步恢复','请前往收件箱查看新邮件。'],
    ['收到新邮件','您有一封新邮件。'],
  ]);
});

test('a pending or clicked push respects the current mailbox filter on this subscription', async () => {
  const events = {};
  const shown = [];
  const opened = [];
  const original = '1'.repeat(64), selected = '2'.repeat(64);
  let flags = 'enabled mail chat preview';
  await runWorker({
    addEventListener: (name, handler) => { events[name] = handler; },
    location: { origin: 'https://example.test' },
    registration: { showNotification: async (_, options) => shown.push(options.data) },
    clients: { matchAll: async () => [], openWindow: async path => opened.push(path) },
  }, () => binding, () => flags);
  let pending;
  const waitUntil = work => { pending = work; };
  const push = (mailScope, kind = 'mail') => {
    events.push({ data: { json: () => ({ binding, kind, mailScope }) }, waitUntil });
    return pending;
  };
  const click = data => {
    events.notificationclick({ notification: { close() {}, data }, waitUntil });
    return pending;
  };
  await push(original);
  flags += ' mail-scope:' + selected;
  await click(shown[0]);
  assert.equal(opened.length, 0);
  await push(original);
  await push(undefined);
  assert.equal(shown.length, 1);
  await push(selected);
  await click(shown.at(-1));
  assert.deepEqual(opened, ['https://example.test/app/mail']);
  await push('system');
  await push(undefined, 'chat');
  assert.equal(shown.length, 4);
});

test('repeated pushes do not alert twice when browser storage is unavailable', async () => {
  const events = {};
  const shown = [];
  const self = {
    addEventListener: (type, fn) => { events[type] = fn; },
    location: { origin:'https://example.test' },
    registration: { showNotification: async title => shown.push(title) },
  };
  await runWorker(self);
  const push = title => {
    let pending;
    events.push({data:{json:()=>({title,binding,notificationId:'e'.repeat(32)})},waitUntil:p=>{pending=p;}});
    return pending;
  };
  const display = self.registration.showNotification;
  self.registration.showNotification = async () => { throw Error('Display temporarily failed'); };
  await push('first');
  self.registration.showNotification = display;
  await Promise.all([push('retry'),push('duplicate')]);
  assert.deepEqual(shown,['retry']);
});

test('push operations respect the active account, permission and exact registration', async t => {
  const origin = 'https://push.example.test';
  const calls = [];
  let scope = 'a';
  const key = new Uint8Array(65);
  key[0] = 4;
  const config = { publicKey: Buffer.from(key).toString('base64url'), endpointHash: null };
  const install = (name, value) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable:true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  };
  const subscription = {
    options:{applicationServerKey:key.buffer}, endpoint:origin+'/fixture',
    toJSON:()=>({}), unsubscribe:async()=>{ calls.push('unsubscribe'); return true; },
  };
  const registration = {
    scope:origin+'/app/', active:{scriptURL:origin+'/mail-push-sw.js', state:'activated'},
    pushManager:{
      getSubscription:async()=>null,
      subscribe:async()=>{calls.push('subscribe');scope='b';return subscription;},
    },
  };
  const serviceWorker = {
    getRegistration:async()=>registration, register:async()=>registration,
    addEventListener(){}, removeEventListener(){},
  };
  install('navigator', { serviceWorker });
  install('location', {origin});
  install('window', {isSecureContext:true,PushManager:class {},dispatchEvent(){}});
  install('Notification', {permission:'granted'});
  install('fixtureScope', ()=>scope);
  install('fixtureRequest', async id => {
    calls.push(id);
    return { response:new Response('{}'), data:id==='pushStatus'?config:{result:'empty'} };
  });
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const code = {
        './http-client.ts':'export const requestApi=globalThis.fixtureRequest,watchMailStream=()=>{},watchNotificationStream=()=>{};',
        './auth/account-session.ts':'export const usesWebAccountApi=true;',
        '../lib/query-client.ts':'export const getMemoryCacheScope=globalThis.fixtureScope;',
      }[specifier];
      return next(code ? 'data:text/javascript,' + encodeURIComponent(code) : specifier, context);
    },
  });
  const push = await import('../../app/frontend/src/services/mail-web-push.ts').finally(()=>hooks.deregister());
  assert.equal(await push.subscribeMailPush(),false);
  assert.ok(calls.includes('subscribe'));
  assert.ok(!calls.includes('pushSubscribe') && !calls.includes('unsubscribe'), 'late browser result mutated another session');
  calls.length=0;
  globalThis.Notification.permission='denied';
  assert.equal(await push.subscribeMailPush(),false);
  assert.ok(!calls.includes('subscribe'));
  assert.equal(await push.testMailPush(),'display_failed');
  assert.ok(!calls.includes('pushTest'));
  globalThis.Notification.permission='granted';
  assert.equal(await push.testMailPush(),'empty');
  assert.ok(calls.includes('pushTest'));
  calls.length = 0;
  registration.pushManager.getSubscription=async()=>({...subscription,expirationTime:Date.now() - 1});
  assert.equal(await push.activeMailPush(),false);
  assert.ok(!calls.includes('pushStatus'), 'an expired subscription cannot be active');
  registration.scope=origin+'/';
  registration.active.scriptURL=origin+'/another-worker.js';
  registration.pushManager.getSubscription=async()=>subscription;
  assert.equal(await push.testMailPush(),'not_received');
  assert.ok(!calls.includes('pushTest'));
  await push.disableMailPush();
  assert.ok(!calls.includes('unsubscribe'), 'disabled an unrelated root-scope worker');
});
