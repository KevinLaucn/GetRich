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
const revisions = { [a]: '1', [b]: '5' };
const commits = { a: 0, b: 0, send: 0, watch: 0, completed: 0, reader: 0 };
let directoryReads = 0;
let reads = 0;
window.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input, location.origin);
  if (url.pathname.endsWith('/sync-status-batch')) {
    reads++;
    return Response.json({ items: url.searchParams.get('accounts').split(',').map(id => ({
      account: id, outcome: 'ok', status: { enabled: true, state: 'running', syncedCount: counts[id], totalCount: 100, lastCompletedAt: null, dataRevision: revisions[id] },
    })) });
  }
  if (url.pathname.endsWith('/mail/accounts')) {
    directoryReads++;
    await new Promise(resolve => setTimeout(resolve, 80));
    return Response.json({ accounts: [] });
  }
  if (url.pathname.endsWith('/health-summary')) return Response.json({});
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
function Watch() { useWatchMailSyncAccounts(accounts); useLayoutEffect(() => { commits.watch++; }); return <span>watch</span>; }
const target = createRoot(document.getElementById('root'));
target.render(<MailSyncProvider><Subscriber id={a} /><Subscriber id={b} /><Send /><Watch /><Completion /><Reader /></MailSyncProvider>);
window.probe = {
  snapshot() { return { commits: {...commits}, a:document.getElementById(a)?.textContent, b:document.getElementById(b)?.textContent, reads, directoryReads }; },
  advance() { counts[a]++; document.dispatchEvent(new Event('visibilitychange')); },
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
    resolve: { alias: { react: resolve(root, '../../node_modules/react'), 'react-dom': resolve(root, '../../node_modules/react-dom') } },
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
  await call('Network.enable');
  await call('Network.setBlockedURLs', { urls: [origin + '/api/*', 'https://*/*', 'http://localhost:4178/*'] });
  await call('Page.navigate', { url: origin });
  await until(s => s?.a === '1' && s.b === '5');
  await wait(150);
  const before = await snapshot();
  await evalJS('window.probe.advance()');
  const after = await until(s => s?.a === '2' && s.b === '5');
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
  const directoryReads = await evalJS('window.probe.directory()');
  assert.equal(directoryReads, 1, 'concurrent directory consumers share a single transport request');
  console.log('Read-only directory consumers = 3, actual requests =', directoryReads);
} finally {
  await browser?.close();
  await server?.close();
  await rm(temp, { recursive: true, force: true });
}
