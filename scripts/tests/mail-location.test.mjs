import assert from 'node:assert/strict';
import test from 'node:test';
import {
  enterMailThread,
  mailFolderRoutes,
  isPlannedMailFolder,
  mailLocation,
  readMailFolderFromUrl,
  writeMailFolderToUrl,
} from '../../app/frontend/src/features/mail/mail-location.ts';

test('mail list folder survives a thread deep-link without entering the shared URL', (t) => {
  const location = new URL('http://localhost:4178/app/mail?tab=starred');
  const history = {
    state: null,
    replaceState(state, _unused, path) { this.pushState(state, _unused, path); },
    pushState(state, _unused, path) {
      this.state = state;
      location.href = new URL(path, location).href;
    },
  };
  const browser = { location, history, dispatchEvent() {} };
  t.mock.method(browser, 'dispatchEvent');
  const globals = Object.fromEntries(['location', 'history', 'window'].map((key) => [
    key, Object.getOwnPropertyDescriptor(globalThis, key),
  ]));
  for (const [key, value] of Object.entries({ location, history, window: browser })) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  t.after(() => {
    for (const [key, descriptor] of Object.entries(globals)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  assert.equal(readMailFolderFromUrl(), '收藏');
  enterMailThread('709e1111-0000-4000-8000-000000000001');
  assert.equal(location.search, '?thread=709e1111-0000-4000-8000-000000000001');
  assert.equal(readMailFolderFromUrl(), '收藏');
  assert.equal(mailLocation(null), '/app/mail?tab=starred');
  writeMailFolderToUrl('草稿', { replace: true });
  assert.equal(location.search, '?tab=drafts');
  assert.equal(readMailFolderFromUrl(), '草稿');
  assert.equal(readMailFolderFromUrl({ onlyLive: true }), '草稿');
  writeMailFolderToUrl('定时发送');
  assert.equal(location.search, '?tab=scheduled');
  assert.equal(readMailFolderFromUrl(), '定时发送');
  assert.equal(readMailFolderFromUrl({ onlyLive: true }), '定时发送');
  for (const slug of ['shared', 'reminders', 'important', 'other', 'unread']) {
    location.search = '?tab=' + slug;
    assert.equal(readMailFolderFromUrl(), '收件箱');
    assert.equal(readMailFolderFromUrl({ onlyLive: true }), '收件箱');
  }
  assert.ok(!mailFolderRoutes.some(([, , slug]) => slug === 'shared'));
  assert.ok(!isPlannedMailFolder('scheduled') && isPlannedMailFolder('reminders'));
  assert.equal(mailFolderRoutes.find(([name]) => name === '收藏')?.[1], 'starred');
});

test('sidebar order and inbox mappings expose unified inbox and All Mail without Gmail partition', () => {
  assert.deepEqual(mailFolderRoutes.map(([label]) => label), [
    '收件箱', '收藏', '草稿', '已发送', '定时发送', '提醒',
    '所有邮件', '已归档', '垃圾邮件', '废纸篓',
  ]);
  assert.deepEqual(mailFolderRoutes.filter(([label]) => ['收件箱', '所有邮件'].includes(label)), [
    ['收件箱', 'inbox', 'inbox'],
    ['所有邮件', 'all', 'all'],
  ]);
});
