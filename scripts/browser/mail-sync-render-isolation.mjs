import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { createServer } from 'vite';
import { startIsolatedChromium } from './isolated-chromium.mjs';

const root = fileURLToPath(new URL('../../app/frontend/', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'mail-sync-render-'));
const probe = `
import React, { useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { NotificationHost, notify } from '@/components/common/notifications';
import { MailSyncProvider, useMailSendQueue, useMailSyncStatus, useWatchMailSyncAccounts, useMailLastCompletedAt, useMailReaderSyncStatus } from '@/features/mail/MailSyncProvider';
import { setActiveCacheScope } from '@/lib/query-client';
import { readMailAccounts } from '@/services/integrations/mail';

const a = 'a'.repeat(64);
const b = 'b'.repeat(64);
const accounts = [{ id: a }, { id: b }];
const user = "render-isolation@example.test";
const next = { accountEmail: user, dataSource: 'live' };
setActiveCacheScope(next);
const counts = { [a]: 1, [b]: 5 };
const states = { [a]: 'running', [b]: 'running' };
const syncId = 'mail-sync:' + a;
const disconnectedId = 'mail-health:disconnected:' + a;
const unconfirmedId = 'mail-health:send:unconfirmed';
let connected = true;
const revisions = { [a]: '1', [b]: '5' };
const commits = { a: 0, b: 0, send: 0, watch: 0, completed: 0, reader: 0 };
let directoryReads = 0;
let reads = 0;
window.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input, location.origin);
  if (url.pathname.endsWith('/sync-status-batch')) {
    reads++;
    return Response.json({ items: url.searchParams.get('accounts').split(',').map(id => ({
      account: id, outcome: 'ok', status: { enabled: true, state: states[id], syncedCount: counts[id], totalCount: 100,
        lastCompletedAt: states[id] === 'complete' ? '2026-04-01T00:00:00Z' : null, dataRevision: revisions[id] },
    })) });
  }
  if (url.pathname.endsWith('/mail/accounts')) {
    directoryReads++;
    await new Promise(resolve => setTimeout(resolve, 80));
    return Response.json({ accounts: [] });
  }
  if (url.pathname.endsWith('/health-summary')) return Response.json({
    accounts: [{ accountId: a, address: 'private@example.test', connected, localMessageCount: 1,
      provider: 'gmail', syncAttempts: 0, syncState: states[a] }],
    overallStatus: connected ? 'ok' : 'error', sendFailed7d: 0, sendSucceeded7d: 0,
    sendUnconfirmed: connected ? 0 : 2, webhookErrors7d: 0, webhookPending: 0, windowDescription: 'fixture',
  });
  throw new Error('Unexpected fixture fetch: ' + url.pathname);
};
function Subscriber({ id }) {
  const { status } = useMailSyncStatus(id);
  useLayoutEffect(() => { commits[id === a ? 'a' : 'b']++; });
  return <span id={id}>{status?.enabled ? status.syncedCount : '-'}</span>;
}
function Send() { useMailSendQueue(); useLayoutEffect(() => { commits.send++; }); return <span>send</span>; }
function Completion() { useMailLastCompletedAt(a); useLayoutEffect(() => { commits.completed++; }); return <span>completion</span>; }
function Reader() { useMailReaderSyncStatus(a); useLayoutEffect(() => { commits.reader++; }); return <span>reader</span>; }
function Watch() {
  const [mailbox, setMailbox] = React.useState('all');
  useWatchMailSyncAccounts(accounts, false, mailbox);
  useLayoutEffect(() => { commits.watch++; window.selectMailbox = setMailbox; });
  return <span>watch</span>;
}
const target = createRoot(document.getElementById('root'));
target.render(<MailSyncProvider><NotificationHost /><Subscriber id={a} /><Subscriber id={b} /><Send /><Watch /><Completion /><Reader /></MailSyncProvider>);
window.probe = {
  snapshot() {
    const notices = [...document.querySelectorAll('[data-sonner-toast][data-removed=false] [data-source=sync]')].map(el => ({
      event: el.dataset.event, placement: el.dataset.placement,
      progress: el.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow'),
    }));
    const health = [disconnectedId, unconfirmedId].filter(id => notify.has(id)).length;
    return { commits: {...commits}, a:document.getElementById(a)?.textContent, b:document.getElementById(b)?.textContent,
      reads, directoryReads, notices, health, activeProgress: notify.has(syncId, 'syncRunning'),
      dismissedProgress: !notify.has('mail-sync:' + b, 'syncRunning') };
  },
  finish() { states[a] = 'complete'; counts[b]++; document.dispatchEvent(new Event('visibilitychange')); },
  receivedAlerts() {
    // Simulate already claimed foreground cards, before any local error poll.
    notify.dismiss(syncId);
    notify.error({ id: syncId, event: 'syncFailed', title: '同步失败', sequence: 0 });
    notify.error({ id: disconnectedId, event: 'authorizationExpired', title: '授权失效' });
    notify.warning({ id: unconfirmedId, event: 'mailSendFailed', title: '发送待确认' });
    return notify.has(syncId, 'syncFailed') && notify.has(disconnectedId) && notify.has(unconfirmedId);
  },
  setHealth(ok) {
    connected = ok;
    states[a] = ok ? 'running' : 'failed';
    counts[a]++;
    document.dispatchEvent(new Event('visibilitychange'));
  },
  advance() { counts[a]++; document.dispatchEvent(new Event('visibilitychange')); },
  resume() {
    notify.dismiss(syncId);
    const removed = !notify.has(syncId);
    window.dispatchEvent(new Event('focus'));
    return removed;
  },
  commit() { counts[a]++; revisions[a] = String(counts[a]); document.dispatchEvent(new Event('visibilitychange')); },
  async directory() { await Promise.all([readMailAccounts(), readMailAccounts(), readMailAccounts()]); return directoryReads; },
};
`;
let server, browser;
try {
  // These harness files live in an isolated temporary Vite root; imports still
  // resolve the real application modules via its existing @ alias.
  await writeFile(join(temp, 'index.html'), '<!doctype html><div id="root"></div><script type="module" src="/probe.tsx"></script>');
  await writeFile(join(temp, 'probe.tsx'), probe);
  server = await createServer({
    configFile: join(root, 'vite.config.js'), root: temp,
    cacheDir: join(temp, 'vite-cache'),
    server: { host: '127.0.0.1', port: 0, fs: { allow: [temp, resolve(root, '../..')] } },
    resolve: {
      alias: {
        react: resolve(root, '../../node_modules/react'),
        'react-dom': resolve(root, '../../node_modules/react-dom'),
        utif: fileURLToPath(import.meta.resolve('utif')),
      },
    },
    logLevel: 'warn',
  });
  await server.listen();
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
  browser = await startIsolatedChromium({ prefix: 'getrich-mail-sync-render-' });
  const socket = browser.socket;
  let seq = 0;
  const call = (method, params = {}) => new Promise((ok, fail) => {
    const id = ++seq;
    const onMessage = ({ data }) => {
      const result = JSON.parse(data);
      if (result.id !== id) return;
      socket.removeEventListener('message', onMessage);
      if (result.error) fail(result.error); else ok(result.result);
    };
    socket.addEventListener('message', onMessage);
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evalJS = async (expression) => {
    const response = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (response.exceptionDetails) throw Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
    return response.result.value;
  };
  const snapshot = () => evalJS('window.probe?.snapshot()');
  async function until(predicate) {
    const deadline = Date.now() + 30_000;
    let current;
    while (Date.now() < deadline) {
      current = await snapshot();
      if (predicate(current)) return current;
      await wait(100);
    }
    throw Error('fixture state not reached: ' + JSON.stringify(current));
  }
  await call('Page.enable');
  await call('Emulation.setFocusEmulationEnabled', { enabled: true });
  await call('Network.enable');
  await call('Network.setBlockedURLs', { urls: [origin + '/api/*', 'https://*/*', 'http://localhost:4178/*'] });
  await call('Page.navigate', { url: origin });
  await until(s => s?.a === '1' && s.b === '5' && s.notices.length === 2);
  await wait(150);
  const before = await snapshot();
  assert.ok(before.notices.every(n => n.event === 'syncRunning' && n.placement === 'corner'));
  await evalJS(`window.firstProgress = document.querySelector('[aria-valuenow="1"]').closest('[data-sonner-toast]'); true`);
  await evalJS('window.probe.advance()');
  const after = await until(s => s?.a === '2' && s.b === '5' && s.notices.some(n => n.progress === '2'));
  assert.equal(await evalJS(`document.querySelector('[aria-valuenow="2"]').closest('[data-sonner-toast]') === window.firstProgress`), true);
  const delta = Object.fromEntries(Object.keys(after.commits).map(id => [id, after.commits[id] - before.commits[id]]));
  console.log('Mailbox A status advance: React commit delta', delta, 'reads delta', after.reads - before.reads);
  assert.ok(delta.a > 0);
  assert.equal(delta.b, 0, 'unrelated mailbox must not commit');
  assert.equal(delta.send, 0, 'send-only consumer must not commit');
  assert.equal(delta.watch, 0, 'watch-only consumer must not commit');
  assert.equal(delta.completed, 0, 'completion-only consumer must not commit during progress');
  assert.equal(delta.reader, 0, 'reader freshness consumer must not commit during progress');
  await evalJS('window.probe.commit()');
  const committed = await until(s => s?.a === '3' && s.b === '5');
  assert.equal(committed.commits.reader - after.commits.reader, 1, 'semantic archive commit notifies reader');
  assert.equal(committed.commits.completed - after.commits.completed, 0);
  await evalJS(`document.querySelector('[aria-valuenow="5"]').closest('[data-source=sync]').querySelector('[aria-label=关闭通知]').click()`);
  await evalJS('window.probe.finish()');
  const finished = await until(s => s.b === '6' && s.notices.length === 1 && s.notices[0].event === 'syncCompleted');
  assert.equal(finished.notices[0].placement, 'corner');
  assert.equal(await evalJS(`window.firstProgress.contains(document.querySelector('[data-event=syncCompleted]'))`), true);
  assert.equal(await evalJS('window.probe.receivedAlerts()'), true);
  await evalJS('window.probe.setHealth(true)');
  await until(s => s.health === 0 && s.notices.some(n => n.event === 'syncRunning' && n.progress === '4'));
  await evalJS('window.probe.setHealth(false)');
  await until(s => s.health === 2 && s.notices.some(n => n.event === 'syncFailed'));
  assert.equal(await evalJS("document.body.innerText.includes('private@example.test')"), false);
  await evalJS('window.probe.setHealth(true)');
  await until(s => s.health === 0 && s.notices.some(n => n.event === 'syncRunning' && n.progress === '6'));
  const beforeResume = await snapshot();
  assert.equal(await evalJS('window.probe.resume()'), true);
  const resumed = await until(s => s.reads > beforeResume.reads && s.activeProgress &&
    s.notices.some(n => n.event === 'syncRunning' && n.progress === '6'));
  assert.equal(resumed.dismissedProgress, true, 'only explicit dismissal should mute the run');
  await evalJS("window.selectMailbox('b'.repeat(64))");
  await until(s => !s.activeProgress);
  await evalJS('window.probe.setHealth(false)');
  await until(s => s.a==='7' && s.health===1);
  assert.equal(await evalJS("document.body.innerText.includes('邮箱授权已断开')"),false);
  await evalJS('window.selectMailbox(null)');
  await until(s => s.health===0);
  await evalJS("window.selectMailbox('all')");
  await until(s => s.health===2);
  console.log('Mailbox scope filters automatic alerts while leaving sync reads and system send reconciliation intact.');
  const directoryReads = await evalJS('window.probe.directory()');
  assert.equal(directoryReads, 1, 'concurrent directory consumers share a single transport request');
  console.log('Read-only directory consumers = 3, actual requests =', directoryReads);
} finally {
  await browser?.close();
  await server?.close();
  await rm(temp, { recursive: true, force: true });
}
