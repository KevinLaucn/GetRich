import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { toast } from 'sonner';
import '../../app/frontend/src/components/common/notifications/__tests__/notification-policy.test.ts';

// Exercise the real service and Sonner store, replacing only the DOM renderer.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './NotificationCard') {
      return next('data:text/javascript,export function NotificationCard(){}', context);
    }
    return next(specifier === './notification-policy' ? specifier + '.ts' : specifier, context);
  },
});
const { notify } = await import('../../app/frontend/src/components/common/notifications/notification-service.ts')
  .finally(() => hooks.deregister());

test.beforeEach(t => {
  globalThis.requestAnimationFrame = setImmediate;
  t.after(() => {
    notify.dismiss();
    delete globalThis.requestAnimationFrame;
  });
});

test('sending, confirmation and failure replace one another without stale actions or permissions', t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const id = 'send-1';
  notify.info({ id, title: '等待发送', event: 'mailSending', undoUntil: Date.now() + 3000,
    action: { label: '撤销发送', onClick() {} } });
  const previous = toast.getToasts()[0];
  assert.equal(previous.position, 'top-center');
  notify.loading({ id, title: '正在确认发送状态', event: 'mailSending' });
  const confirming = toast.getToasts()[0];
  assert.equal(confirming.jsx.props.notification.undoUntil, undefined);
  assert.equal(confirming.jsx.props.notification.action, undefined);
  notify.error({ id, event: 'mailSendFailed', duration: Infinity, title: '发送失败' });
  assert.equal(toast.getToasts().length, 1);
  assert.equal(toast.getToasts()[0].position, 'bottom-right');
  notify.success({ id, event: 'mailSent', title: '已受理' });
  previous.onAutoClose(previous);
  assert.ok(notify.has(id));
  assert.equal(toast.getToasts().length, 1);
  assert.equal(toast.getToasts()[0].duration, 4000);
  assert.equal(toast.getToasts()[0].position, 'top-center');
});

test('undo remains visible in a burst of short feedback and the displaced feedback returns', () => {
  for (const id of ['a', 'b', 'c']) notify.success({ id, title: id });
  notify.info({ id: 'undo', event: 'mailSending', undoUntil: Date.now() + 3000,
    action: { label: '撤销发送', onClick() {} } });
  const visible = () => toast.getToasts().map(item => item.jsx.props.notification.id);
  assert.equal(visible().length, 3);
  assert.ok(visible().includes('undo'));
  notify.dismiss('undo');
  assert.deepEqual(visible().sort(), ['a', 'b', 'c']);
});

test('ongoing mailbox sync leaves room for new mail and an open signal together', () => {
  for (const id of ['first', 'second']) notify.progress({ id, event: 'syncRunning', progress: 30 });
  notify.info({ id: 'mail', event: 'mailReceived' });
  notify.info({ id: 'open', event: 'mailOpened' });
  const ids = () => toast.getToasts().map(item => item.jsx.props.notification.id);
  assert.equal(ids().length, 3);
  assert.ok(ids().includes('mail') && ids().includes('open'));
  notify.dismiss('open');
  assert.deepEqual(ids().sort(), ['first', 'mail', 'second']);
});

test('a new sync run supersedes an unsequenced alert, but old progress cannot regress a result', () => {
  notify.error({ id: 'sync', event: 'syncFailed' });
  notify.progress({ id: 'sync', event: 'syncRunning', progress: 5, sequence: 1 });
  assert.ok(notify.has('sync', 'syncRunning'));
  notify.success({ id: 'sync', event: 'syncCompleted', sequence: 2 });
  notify.progress({ id: 'sync', event: 'syncRunning', progress: 10, sequence: 2 });
  assert.ok(notify.has('sync', 'syncCompleted'));
});

test('progress can coexist with grouped, individually recoverable alerts and incoming mail', () => {
  notify.warning({ id: 'a', event: 'authorizationExpired', title: '需要授权' });
  notify.error({ id: 'b', event: 'connectionLost', title: '连接异常' });
  notify.progress({ id: 'sync', event: 'syncRunning', progress: 31, sequence: 3 });
  assert.equal(notify.has('sync', 'syncRunning'), true);
  assert.equal(notify.has('sync', 'syncFailed'), false);
  notify.update('sync', { progress: 5, sequence: 1 });
  notify.info({ id: 'mail', event: 'mailReceived', title: '新邮件' });
  const cards = () => toast.getToasts().map(item => item.jsx.props);
  assert.equal(cards().length, 3);
  assert.equal(cards().find(c => c.notification.id === 'sync').notification.progress, 31);
  assert.deepEqual(cards().find(c => c.issues).issues.map(i => i.id), ['a', 'b']);
  notify.dismiss('a');
  assert.deepEqual(cards().find(c => c.issues).issues.map(i => i.id), ['b']);
  notify.dismiss('b');
  assert.deepEqual(cards().map(c => c.notification.id), ['sync', 'mail']);
});

test('scope switch cancels delayed notices and ignores stale dismissals and late state changes', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  notify.setScope('first');
  notify.loading({ id: 'delay', event: 'syncRunning', title: '准备', loadingDelayMs: 300 });
  assert.equal(notify.has('delay'), true);
  assert.equal(notify.has('delay', 'syncRunning'), true);
  assert.equal(toast.getToasts().length, 0);
  notify.progress({ id: 'sync', event: 'syncRunning', title: '同步', progress: 10 });
  const previous = toast.getToasts()[0];
  notify.update('sync', { tone: 'success', title: '完成' });
  notify.setScope('next');
  notify.info({ id: 'sync', title: '新的工作区' });
  previous.jsx.props.onDismiss('sync');
  notify.error({ id: 'sync', scopeKey: 'first', title: '错误' });
  t.mock.timers.tick(1000);
  assert.equal(notify.has('delay'), false);
  assert.equal(toast.getToasts().length, 1);
  assert.equal(toast.getToasts()[0].jsx.props.notification.title, '新的工作区');
});

test('queued or displaced feedback expires at its original deadline and cannot replay', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  for (const id of ['one','two','three','four']) notify.info({ id, placement: 'corner', title: id, duration: 700 });
  t.mock.timers.tick(450);
  notify.error({ id: 'failed', title: '已失败', duration: 2000 });
  t.mock.timers.tick(260);
  assert.equal(notify.has('four'), false);
  notify.dismiss('failed');
  assert.equal(toast.getToasts().some(t => ['three', 'four'].includes(t.jsx.props.notification.id)), false);
});

test('privacy changes remove active, hidden, delayed and finishing items without touching unrelated actions', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  for (const id of ['one','two','three','four']) notify.info({ id, event: 'mailReceived', title: 'sender' });
  notify.loading({ id: 'later', event: 'mailReceived', title: 'sender', loadingDelayMs: 200 });
  notify.loading({ id: 'finishing', title: '读取中' });
  notify.update('finishing', { tone: 'success', event: 'mailReceived', title: 'sender' });
  notify.info({ id: 'keep', event: 'mailSending', title: '等待发送' });
  notify.dismissWhere(item => item.event === 'mailReceived');
  t.mock.timers.tick(1000);
  for (const id of ['one','two','three','four','later','finishing']) assert.equal(notify.has(id), false);
  assert.deepEqual(toast.getToasts().map(t => t.jsx.props.notification.id), ['keep']);
});

test('only an explicit close or swipe fires the user dismissal callback', () => {
  let calls = 0;
  const progress = { id: 'progress', event: 'syncRunning', onDismiss: () => calls++ };
  notify.progress(progress);
  const retired = toast.getToasts()[0];
  notify.dismiss('progress');
  retired.onDismiss(retired);
  assert.equal(calls, 0);
  notify.progress(progress);
  const card = toast.getToasts()[0];
  card.jsx.props.onDismiss('progress', true);
  card.onDismiss(card);
  assert.equal(calls, 1);
});

test('a burst has bounded waiting space and uses only the remaining lifetime when a slot frees up', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  for (let i = 1; i <= 20; i++) notify.info({ id: String(i), title: 'new', duration: 1000 });
  assert.equal(Array.from({ length: 20 }, (_, i) => notify.has(String(i+1))).filter(Boolean).length, 9);
  t.mock.timers.tick(650);
  notify.dismiss('1');
  assert.ok(toast.getToasts().some(card => card.duration === 350));
});
