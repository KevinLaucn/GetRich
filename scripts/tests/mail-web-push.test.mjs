import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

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

  tabs = [];
  self.registration.showNotification = async (...args) => { shown.push(args); };
  const sent = '/app/mail?tab=sent';
  events.push({
    data: {json: () => ({kind:'mail', title:'邮件未发送', body:'请在邮件的发送记录中查看。', path:sent})},
    waitUntil,
  });
  await pending;
  const [failureTitle, failureNotice] = shown.at(-1);
  assert.equal(failureTitle, '邮件未发送');
  assert.equal(failureNotice.body, '请在邮件的发送记录中查看。');
  assert.equal(failureNotice.data.path, sent);
  events.notificationclick({ notification:{close(){}, data:failureNotice.data},waitUntil }); await pending;
  assert.equal(opened.at(-1), 'http://localhost:4178'+sent);
});
