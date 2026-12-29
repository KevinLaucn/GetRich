import { startIsolatedChromium } from './isolated-chromium.mjs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { isNavigationContextError, navigateDocument } from './document-ready.mjs';
import { createCdpFixtureTasks } from './cdp-fixture-tasks.mjs';

const preview = process.env.GETRICH_PREVIEW_URL && new URL(process.env.GETRICH_PREVIEW_URL);
if (preview) assert.ok(
  preview.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(preview.hostname) &&
  preview.port && preview.port !== '4178' && !preview.username && !preview.password &&
  preview.pathname === '/' && !preview.search && !preview.hash,
  'GETRICH_PREVIEW_URL must be an isolated HTTP loopback origin on an explicit non-4178 port',
);
const freePort = async (requestedPort = 0) => new Promise((resolve, reject) => {
  const server = createServer().once('error', reject).listen(requestedPort, '127.0.0.1', () => {
    const port = server.address().port;
    server.close(error => error ? reject(error) : resolve(port));
  });
});
const requestedPort = Number(process.env.GETRICH_MAIL_BROWSER_PORT ?? 0);
assert.ok(Number.isInteger(requestedPort) && requestedPort >= 0 && requestedPort <= 65535 &&
  requestedPort !== 4178, 'GETRICH_MAIL_BROWSER_PORT must be 0 or an unused non-4178 port');
const PORT = preview ? Number(preview.port) : await freePort(requestedPort);
assert.ok(PORT !== 4178, 'Do not use the shared development preview');
const cdpTimeoutMs = Number(process.env.GETRICH_BROWSER_CDP_TIMEOUT_MS ?? 30_000);
assert.ok(Number.isInteger(cdpTimeoutMs) && cdpTimeoutMs >= 1000 && cdpTimeoutMs <= 180_000,
  'GETRICH_BROWSER_CDP_TIMEOUT_MS must be between 1000 and 180000');
const traceCommands = process.env.GETRICH_BROWSER_TRACE === '1';
const BASE_URL = preview ? preview.origin : `http://127.0.0.1:${PORT}`;
const ACC_1 = '1'.repeat(64);
const ACC_2 = '2'.repeat(64);
const CURSOR_P2 = 'c'.repeat(64);
const T_COLD = 'a'.repeat(64);
const T_PAGE2 = 'b'.repeat(64);
const T_STARRED = 'd'.repeat(64);
const T_SENT = 'e'.repeat(64);
const T_ACC2 = 'f'.repeat(64);

// CI passes a managed isolated preview; otherwise start Vite directly so
// killing the process does not leave an orphaned npm child listening.
const vite = preview ? undefined : spawn(
  process.execPath,
  [fileURLToPath(new URL('../../node_modules/vite/bin/vite.js', import.meta.url)), '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'],
  {
    cwd: fileURLToPath(new URL('../../app/frontend/', import.meta.url)),
    env: { ...process.env, GETRICH_PRODUCTION_BUILD: '1', FACAI_ACCOUNT_API_BUILD: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);

// Drain stdout/stderr so a busy local transform cannot block its child.
let viteOutput = '', viteExited = false, viteError;
for (const output of [vite?.stdout, vite?.stderr]) {
  output?.on('data', bytes => { viteOutput = (viteOutput + bytes.toString()).slice(-4096); });
}
vite?.once('exit', () => { viteExited = true; });
vite?.once('error', error => { viteError = error; });
let viteReady = false;
for (let i = 0; i < 60; i++) {
  try {
    if (viteExited || viteError) break;
    const res = await fetch(`${BASE_URL}/`, { signal: AbortSignal.timeout(2000) });
    if (res.ok && !viteExited && !viteError) {
      viteReady = true;
      break;
    }
  } catch { /* transient while Vite starts */ }
  await wait(200);
}
if (!viteReady) {
  vite?.kill('SIGKILL');
  throw new Error('Vite dev server failed to start on ' + BASE_URL + '; ' + (viteError?.message ?? viteOutput));
}


console.info(`Mail regression fixture: ${BASE_URL}; CDP command timeout ${cdpTimeoutMs}ms; flags ${process.argv.slice(2).join(' ') || '(default)'}`);
const noUndo = process.argv.includes('--no-undo');
const admissionAudit = process.argv.includes('--admission-proof') ? 'proof' :
  process.argv.includes('--admission-http-error') ? 'http-error' : null;
const chatOnly = process.argv.includes('--chat-only');
const receipts = [];
let previewRequests = 0;
let browser;
let testFailed = false;
const fixtureTasks = createCdpFixtureTasks();
regression: try {
  browser = await startIsolatedChromium({ prefix: 'getrich-mail-p2-' });
  const ws = browser.socket;
  let id = 0;
  const listeners = new Set();
  const pending = new Map();
  const recentRoutes = [];
  const failPending = () => {
    for (const reject of [...pending.values()]) reject(Error('CDP WebSocket closed'));
  };
  ws.addEventListener('close', failPending);
  ws.addEventListener('error', failPending);
  ws.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data);
    for (const fn of listeners) fn(msg);
  });
  const call = (method, params = {}) =>
    new Promise((ok, fail) => {
      const seq = ++id;
      const detail = method === 'Runtime.evaluate' ? String(params.expression ?? '').slice(0, 180)
        : method === 'Page.navigate' ? params.url : '';
      if (method === 'Page.navigate' || method === 'Page.reload' ||
          (traceCommands && method !== 'Fetch.fulfillRequest')) {
        console.info(`CDP #${seq} ${method} ${detail}`);
      }
      const cleanup = () => {
        clearTimeout(timer);
        listeners.delete(read);
        pending.delete(seq);
      };
      const reject = error => { cleanup(); fail(error); };
      const read = (msg) => {
        if (msg.id !== seq) return;
        cleanup();
        if (msg.error) fail(Object.assign(new Error(msg.error.message), msg.error));
        else ok(msg.result);
      };
      const timer = setTimeout(() => reject(Error(
        `CDP #${seq} ${method} timed out after ${cdpTimeoutMs}ms: ${detail}; recent fixture routes: ${recentRoutes.join(', ')}`,
      )), cdpTimeoutMs);
      listeners.add(read);
      pending.set(seq, reject);
      try { ws.send(JSON.stringify({ id: seq, method, params })); }
      catch (error) { reject(error); }
    });
  const evaluate = async (expression) => {
    const r = await call('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) {
      throw Error(r.exceptionDetails.exception?.description ?? 'Browser evaluation failed');
    }
    return r.result.value;
  };

  const inboxRequests = [];
  const sendRequests = [];
  let composeOriginalReads = 0;
  const cancelRequests = [];
  const admissionStatusReads = [];
  const admissionReleaseRequests = [];
  const replyOptionsAudit = process.argv.includes('--reply-send-options');
  const folderMembershipAudit = process.argv.includes('--folder-membership-receipts');
  let archivedFixture = false;
  let trashedFixture = false;
  let receiptFormal = false;
  const archiveSiblingAudit = process.argv.includes('--archive-sibling');
  const sendFailureAudit = process.argv.includes('--sent-failure-indicators');
  const failedJob = '00000000-0000-4000-8000-000000000321';
  const sendHistoryAccounts = [];
  let siblingArrived = false;
  const preferencesAudit = process.argv.includes('--mail-preferences');
  let failDirectory = process.argv.includes('--directory-error');
  let directoryReads = 0;
  let savedSendArchive = true;
  let preferenceWrites = 0;
  let preferenceReads = 0;
  let sendPollCount = 0;
  let retryConfirmed = false;
  let confirmedAtProvider = false;
  let bulkSubject = '';
  let archiveShouldFail = true;
  let slowStarredMs = 0;
  const mailTotalCount = process.argv.includes('--unknown-total')
    ? null
    : process.argv.includes('--empty-total') ? 0 : 1240;
  let mailTotalRequests = 0;

  await call('Page.enable');
  await call('Fetch.enable', { patterns: [{ urlPattern: `${BASE_URL}/api/*` }] });

  const handleFixture = async (msg) => {
    const { requestId, request } = msg.params;
    const url = new URL(request.url);
    const path = url.pathname;
    recentRoutes.push(`${request.method} ${path}`);
    if (recentRoutes.length > 12) recentRoutes.shift();
    if (traceCommands) console.info(`Fixture ${request.method} ${path}`);

    const reply = async (status, body) => {
      const json = JSON.stringify(body);
      await call('Fetch.fulfillRequest', {
        requestId,
        responseCode: status,
        responseHeaders: [
          { name: 'content-type', value: 'application/json' },
          { name: 'cache-control', value: 'no-store' },
        ],
        body: Buffer.from(json).toString('base64'),
      }).catch((error) => {
        // Document reload intentionally cancels in-flight reads. CDP drops
        // their interception IDs; this is not a provider write or a successful
        // response. Keep unexpected CDP failures and all mutation errors fatal.
        if (request.method === 'GET' &&
            (folderMembershipAudit || (preferencesAudit && path === '/api/mail/notification-preview')) &&
            error.code === -32602 && error.message === 'Invalid InterceptionId.') return;
        throw error;
      });
    };

    if (path === '/api/account/session') {
      return reply(200, {
        email: 'admin@example.com',
        isSuperAdmin: true,
      });
    }
    if (path === '/api/account/integrations/lifecycle') {
      return reply(200, {
        integrations: [
          {
            providerId: 'gmail',
            enabled: true,
            configured: true,
            health: 'healthy',
            connectedAccounts: 2,
            runtimeState: 'running',
            capabilities: { mail: true, chat: false, commerce: false, translation: false },
          },
          {
            providerId: 'zernio',
            enabled: false,
            configured: false,
            health: 'disabled',
            connectedAccounts: 0,
            runtimeState: 'disabled',
            capabilities: { mail: false, chat: true, commerce: false, translation: false },
          },
          {
            providerId: 'frankfurter',
            enabled: true,
            configured: true,
            health: 'healthy',
            connectedAccounts: 0,
            runtimeState: 'running',
            capabilities: { mail: false, chat: false, commerce: true, translation: false },
          },
        ],
      });
    }
    if (path === '/api/account/mail-preferences') {
      if (request.method === 'GET') preferenceReads++;
      if (preferencesAudit && request.method === 'PATCH') {
        const patch = JSON.parse(request.postData || '{}');
        assert.equal(typeof patch.mailAutoArchiveOnSend, 'boolean');
        savedSendArchive = patch.mailAutoArchiveOnSend;
        preferenceWrites++;
      }
      return reply(200, {
        mailRemoteImagesEnabled: false,
        mailRemoteImagesMode: 'manual',
        mailOpenTrackingEnabled: false,
        mailBlockTrackersEnabled: true,
        mailNotificationsEnabled: !chatOnly,
        ...(chatOnly ? { chatNotificationsEnabled: true } : {}),
        mailNotificationScope: 'all',
        mailNotificationPreview: true,
        mailNotificationSound: false,
        quietHoursEnabled: false,
        quietHoursStart: '22:00',
        quietHoursEnd: '08:00',
        browserNotificationsEnabled: false,
        mailDefaultSendAccount: 'primary',
        mailDefaultReplyMode: 'reply',
        mailUndoSendSeconds: noUndo ? 0 : 5,
        mailAutoArchiveOnSend: preferencesAudit
          ? savedSendArchive : !replyOptionsAudit || process.argv.includes('--default-archive'),
        ...(preferencesAudit ? { chatNotificationsEnabled: false } : {}),
        mailBlockedSenders: [],
      });
    }
    // Exercise backward compatibility with an SSE-only server without the delivery endpoint.
    if (chatOnly && path === '/api/account/notifications/wait') return reply(404, { error: 'missing_route' });
    if (chatOnly && path === '/api/account/mail-push/foreground/ack') {
      receipts.push(JSON.parse(request.postData).receipt);
      return reply(200, { accepted: true });
    }
    if (chatOnly && path === '/api/mail/notification-preview') {
      previewRequests++;
      return reply(200, { messages: [] });
    }
    if (path === '/api/integrations/gmail') {
      return reply(200, {
        configured: true,
        enabled: true,
        syncEnabled: true,
        pubsubEnabled: false,
        trackingEnabled: true,
        clientId: 'fixture-client',
        hasClientSecret: true,
        callbackUrl: 'http://127.0.0.1:4189/api/integrations/gmail/callback',
      });
    }
    if (path === '/api/mail/accounts') {
      directoryReads++;
      if (failDirectory) return reply(500, { error: 'storage_error' });
      return reply(200, {
        accounts: [
          { id: ACC_1, email: 'alice@example.com', provider: 'google', canWrite: true, canTrack: false, aliases: [] },
          { id: ACC_2, email: 'bob@example.com', provider: 'google', canWrite: true, canTrack: false, aliases: [] },
        ],
      });
    }
    if (path === '/api/mail/unread-count') {
      return reply(200, { unreadCount: 3 });
    }
    if (path === '/api/mail/sidebar-counts') {
      mailTotalRequests++;
      return reply(200, { allCount: mailTotalCount, importantCount: 7, junkUnreadCount: 0, trashUnreadCount: 0 });
    }
    if (path === '/api/mail/sync-status' || path === '/api/mail/sync-status-batch') {
      assert.equal(request.method, 'GET');
      const status = account => account === ACC_2
        ? { enabled: false, state: 'disabled', syncedCount: 0, totalCount: null, lastCompletedAt: null }
        : { enabled: true, state: 'complete', syncedCount: 42, totalCount: 42, lastCompletedAt: null, lastSyncedAt: '2026-12-16T10:00:00Z' };
      if (path.endsWith('-batch')) return reply(200, { items: url.searchParams.get('accounts').split(',').map(account => ({ outcome: 'ok', account, status: status(account) })) });
      return reply(200, status(url.searchParams.get('account')));
    }
    if (path === '/api/mail/contact-picture') {
      return reply(200, { url: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' });
    }
    if (path === '/api/mail/send-history') {
      sendHistoryAccounts.push(url.searchParams.get('account'));
      if (sendFailureAudit) assert.equal(url.searchParams.get('includeThreadRefs'), 'true');
      const base = { submittedAt: '2026-12-20T10:00:00Z', updatedAt: '2026-12-20T10:01:00Z' };
      return reply(200, { truncated: false, items: sendFailureAudit && url.searchParams.get('account') === ACC_1 ? [
        { ...base, jobId: failedJob, state: 'failed', errorCode: 'provider_limit' },
        { ...base, jobId: '00000000-0000-4000-8000-000000000322', state: 'unconfirmed' },
        { ...base, jobId: '00000000-0000-4000-8000-000000000323', state: 'sent',
          deliveryFailure: { smtpCode: 550, reportedAt: base.updatedAt, threadIds: [T_SENT] } },
      ] : [] });
    }
    if (path === '/api/mail/inbox') {
      const account = url.searchParams.get('account') || ACC_1;
      const view = url.searchParams.get('view') || 'inbox';
      const cursor = url.searchParams.get('cursor') || '';
      inboxRequests.push({ account, view, cursor });
      if (folderMembershipAudit && account === ACC_1) {
        const thread = { id: T_COLD, subject: 'Cold Inbox Thread', snippet: 'Original', unread: false,
          starred: false, hasAttachments: false, timestamp: 1700000090, count: 1, participants: [] };
        const visible = trashedFixture ? view === 'trash' : view === 'all' ||
          (archivedFixture ? view === 'archive' : view === 'inbox');
        const threads = visible ? [thread] : [];
        if (view === 'sent' && receiptFormal) threads.push({ ...thread, id: T_SENT, subject: 'Accepted Fixture' });
        return reply(200, { threads, nextCursor: null, source: 'archive' });
      }
      if (archiveSiblingAudit && siblingArrived) {
        return reply(200, { threads: [{ id: T_COLD, subject: 'New sibling stays in Inbox',
          snippet: 'New reply', unread: true, starred: false, hasAttachments: false, timestamp: 1700000190,
          count: 2, participants: [] }], nextCursor: null, source: 'archive' });
      }
      if (view === 'important' || view === 'other') {
        return reply(200, { threads: [{
          id: view === 'important' ? T_STARRED : T_PAGE2,
          subject: view === 'important' ? 'Important inbox fixture' : 'Other inbox fixture',
          snippet: '', unread: view === 'other', starred: false, hasAttachments: false,
          timestamp: 1700000200, count: 1, participants: [],
        }], nextCursor: null, source: 'archive' });
      }

      if (view === 'starred' && slowStarredMs > 0) {
        await wait(slowStarredMs);
      }
      if (account === ACC_2) {
        return reply(200, {
          threads: [{ id: T_ACC2, subject: 'Acc2 Thread', snippet: 'Account 2', unread: true, starred: false, hasAttachments: false, timestamp: 1700000100, count: 1, participants: [{ name: 'Bob', email: 'bob@example.com' }] }],
          nextCursor: null,
        });
      }
      if (view === 'starred') {
        return reply(200, {
          threads: [{ id: T_STARRED, subject: 'Starred Thread', snippet: 'Starred', unread: false, starred: true, hasAttachments: false, timestamp: 1700000200, count: 1, participants: [{ name: 'Star', email: 'star@example.com' }] }],
          nextCursor: null,
        });
      }
      if (bulkSubject && view === 'all' && !cursor) {
        const bulk = Array.from({ length: 1000 }, (_, i) => ({
          id: i.toString(16).padStart(64, '0'),
          subject: `${bulkSubject} ${i}`,
          snippet: `Snippet ${i}`,
          unread: i % 3 === 0,
          starred: false,
          hasAttachments: false,
          timestamp: 1700000000 - i * 60,
          count: 1,
          participants: [{ name: `User ${i}`, email: `u${i}@example.com` }],
        }));
        return reply(200, { threads: bulk, nextCursor: null });
      }
      if (view === 'sent') {
        return reply(200, {
          threads: [{ id: T_SENT, subject: retryConfirmed ? 'Confirmed Thread' : 'Sent Thread', snippet: 'Sent', unread: false, starred: false, hasAttachments: false, timestamp: 1700000300, count: 1, participants: [{ name: 'Out', email: 'out@example.com' }], representativeFrom:[{name:'Alice',email:'alice@example.com'}], representativeTo:[{name:'Customer',email:'customer@example.com'}] }],
          nextCursor: null,
        });
      }
      if (cursor === CURSOR_P2) {
        return reply(200, {
          threads: [{ id: T_PAGE2, subject: 'Page 2 Thread', snippet: 'Second Page', unread: false, starred: false, hasAttachments: false, timestamp: 1700000050, count: 1, participants: [{ name: 'Two', email: 'two@example.com' }] }],
          nextCursor: null,
        });
      }
      return reply(200, {
        threads: [{ id: T_COLD, subject: 'Cold Inbox Thread', snippet: 'First Page', unread: true, starred: false, hasAttachments: false, timestamp: process.argv.includes('--row-layout') ? Math.floor(Date.now() / 1000) : 1700000090, count: 1, participants: [{ name: 'Other', email: 'other@example.com' }], representativeFrom:[{name:'Customer With A Very Long Name',email:'customer@example.com'}], representativeTo:[{name:'Alice',email:'alice@example.com'}] }],
        nextCursor: CURSOR_P2,
      });
    }
    if ((replyOptionsAudit || archiveSiblingAudit || folderMembershipAudit) && (path.endsWith('/mail/thread') || path.endsWith('/mail/message'))) {
      if (replyOptionsAudit && path.endsWith('/mail/message') && url.searchParams.get('purpose') === 'compose') {
        composeOriginalReads += 1;
        await wait(140); // Typing during source verification may not restart this GET.
      }
      const message = { id: '3'.repeat(64), subject: 'Cold Inbox Thread', body: '<p>Original fixture</p>',
        snippet: 'Original fixture', from: [{ name: 'Sender', email: 'sender@example.test' }],
        to: [{ name: 'Alice', email: 'alice@example.com' }], cc: [], replyTo: [], timestamp: 1700000090,
        bodyMissing: false, truncated: false, inlineIds: [], files: [], attachments: [] };
      return reply(200, path.endsWith('/thread') ? { messages: [message], nextCursor: null } : { message });
    }
    if (path === '/api/mail/trash' && folderMembershipAudit) {
      const body = request.postData ? JSON.parse(request.postData) : {};
      trashedFixture = !body.restore;
      // Explicit restore is a move to Inbox and clears the internal archive.
      if (body.restore) archivedFixture = false;
      return reply(200, body.restore ? { restored: true } : { trashed: true });
    }
    if (path === '/api/mail/archive') {
      await wait(80);
      if (folderMembershipAudit) {
        archivedFixture = true;
        return reply(200, { archived: true });
      }
      if (archiveSiblingAudit) {
        siblingArrived = true;
        return reply(200, { archived: true });
      }
      if (archiveShouldFail) {
        return reply(500, { error: 'provider_unavailable' });
      }
      return reply(200, { archived: true });
    }
    if (path === '/api/mail/send') {
      const body = request.postData ? JSON.parse(request.postData) : {};
      sendRequests.push(body);
      if (admissionAudit) {
        assert.equal(request.method, 'POST');
        assert.equal(Object.entries(request.headers).find(([name]) => name.toLowerCase() === 'x-getrich-mail-send-protocol')?.[1], '4');
        return admissionAudit === 'proof'
          ? reply(200, { sent: false, jobId: '00000000-0000-4000-8000-000000000099', state: 'cancelled',
            errorCode: 'provider_auth', admissionRejected: true, rejectedRequestKey: body.requestKey })
          : reply(401, { error: 'provider_auth' });
      }
      if (replyOptionsAudit) {
        const jobId = '90000000-0000-4000-8000-' + String(sendRequests.length).padStart(12, '0');
        return reply(202, { sent: false, jobId, state: 'pending' });
      }

      if (sendRequests.length === 3) {
        retryConfirmed = true;
        return reply(200, { sent: true });
      }
      const undoUntil = body.delaySeconds > 0
        ? new Date(Date.now() + body.delaySeconds * 1000).toISOString()
        : undefined;
      return reply(200, { sent: false, jobId: '00000000-0000-0000-0000-000000000099', state: 'pending', ...(undoUntil ? { undoUntil } : {}) });
    }
    if (admissionAudit && path.startsWith('/api/mail/send/')) {
      if (path.endsWith('/release')) {
        admissionReleaseRequests.push(path);
        return reply(409, { error: 'fixture_unexpected_release' });
      }
      assert.equal(request.method, 'GET', 'Admission recovery must use status reads only');
      admissionStatusReads.push(decodeURIComponent(path.split('/').at(-1)));
      // The first observation models an active, uncertain submission. Once
      // the user wakes that existing attempt, model an exhausted reconciliation.
      return reply(200, { jobId: '00000000-0000-4000-8000-000000000099', state: 'unconfirmed',
        ...(admissionStatusReads.length > 1 ? { errorCode: 'send_unconfirmed' } : {}) });
    }
    if (replyOptionsAudit && /\/mail\/send\/90000000-0000-4000-8000-[0-9]{12}$/.test(path)) {
      const jobId = path.split('/').at(-1);
      const sent = sendRequests[Number(jobId.slice(-12)) - 1];
      return reply(200, { jobId, state: 'sent', ...(
        sent?.archiveAfterSend && process.argv.includes('--archive-failure')
          ? { errorCode: 'mail_sent_archive_failed' } : {}
      ) });
    }
    if (path === '/api/mail/send/00000000-0000-0000-0000-000000000099/cancel') {
      cancelRequests.push(path);
      return reply(200, { jobId: '00000000-0000-0000-0000-000000000099', cancelled: true, state: 'cancelled' });
    }
    if (path === '/api/mail/send/00000000-0000-0000-0000-000000000099') {
      sendPollCount += 1;
      if (!noUndo && sendRequests.length === 1) {
        return reply(200, {
          jobId: '00000000-0000-0000-0000-000000000099',
          state: 'pending',
        });
      }
      if (confirmedAtProvider) {
        retryConfirmed = true;
        return reply(200, {
          jobId: '00000000-0000-0000-0000-000000000099',
          state: 'sent',
          messageId: 'gm-confirmed-1',
          threadId: 'th-confirmed-1',
        });
      }
      return reply(200, {
        jobId: '00000000-0000-0000-0000-000000000099',
        state: 'unconfirmed',
        // Active unknown outcomes have not exhausted the backend watcher.
      });
    }
    return reply(200, {});
  };
  listeners.add(msg => {
    if (msg.method === 'Fetch.requestPaused') fixtureTasks.run(() => handleFixture(msg));
  });

  if (chatOnly) {
    await call('Emulation.setFocusEmulationEnabled', { enabled: true });
    await call('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.EventSource = class extends EventTarget {
        constructor(url) { super(); this.url = url; window.stream = this; }
        close() { if (window.stream === this) window.stream = null; }
      };
    ` });
    await call('Page.navigate', { url: `${BASE_URL}/app/mail` });
    for (let i = 0; i < 150; i++) {
      if (await evaluate("document.body?.innerText.includes('Cold Inbox Thread') && !!window.stream")) break;
      await wait(80);
    }
    const streamUrl = await evaluate('window.stream?.url');
    assert.equal(new URL(streamUrl, BASE_URL).href, `${BASE_URL}/api/account/mail-push/foreground`);
    const receipt = '11111111-2222-4333-8444-555555555555';
    await evaluate(`(async () => {
      await navigator.serviceWorker.register('/mail-push-sw.js', { scope: '/app/' });
      await navigator.serviceWorker.ready;
      const event = {
        id: 'a'.repeat(32), kind: 'chat_message', title: 'Chat alert', description: 'Fixture text',
        createdAt: new Date().toISOString(), receipt: '${receipt}', previewRedacted: false,
        path: '/app/chat', recipient: 'admin@example.com', workspaceScope: 'test',
        channel: 'instagram', sourceAccountId: 'acc-ig-1',
        target: { type: 'chat_conversation', channel: 'instagram', accountId: 'acc-ig-1', conversationId: 'conv-0' },
      };
      window.stream.dispatchEvent(new MessageEvent('notification', { data: JSON.stringify(event) }));
    })()`);
    for (let i = 0; i < 100 && !receipts.length; i++) await wait(50);
    assert.deepEqual(receipts, [receipt]);
    assert.ok(await evaluate("document.body.innerText.includes('Chat alert')"));
    assert.equal(previewRequests, 0);
    console.log('Verified chat-only foreground delivery and acknowledgement without mail polling.');
    break regression;
  }
  if (process.argv.includes('--row-layout')) {
    await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 940, deviceScaleFactor: 1, mobile: false });
  }
  if (preferencesAudit) {
    const until = async (expression) => {
      for (let i = 0; i < 200; i++) {
        try {
          if (await evaluate(expression)) return;
        } catch (error) {
          if (!isNavigationContextError(error)) throw error;
        }
        await wait(40);
      }
      throw new Error('Mail preference did not become available: ' + expression);
    };
    await call('Page.navigate', { url: `${BASE_URL}/app/settings/mail` });
    const findTrigger = (label) => `document.querySelector('button[aria-label="默认发送动作：${label}"]:not(:disabled)')`;
    await until(`Boolean(${findTrigger('发送并归档')})`);
    await evaluate(`${findTrigger('发送并归档')}.click()`);
    const send = `[...document.querySelectorAll('[role=menuitemradio]')].find(el => el.textContent.trim() === '发送')`;
    await until(`Boolean(${send})`);
    await evaluate(`(${send}).click()`);
    await until(`Boolean(${findTrigger('发送')})`);
    assert.equal(preferenceWrites, 1);
    assert.equal(savedSendArchive, false);
    const readsBeforeReload = preferenceReads;
    await call('Page.navigate', { url: `${BASE_URL}/app/settings/mail?verifyPreference=1` });
    await until(`location.search === '?verifyPreference=1' && Boolean(${findTrigger('发送')})`);
    assert.ok(preferenceReads > readsBeforeReload, 'Reload must read the saved preference again');
    assert.equal(preferenceWrites, 1, 'Reload must not write the preference again');
    console.log('Browser: strict preference read, save, and retained selection verified.');
    break regression;
  }
  const corruptDirectory = process.argv.includes('--corrupt-directory');
  if (corruptDirectory) {
    await call('Page.addScriptToEvaluateOnNewDocument', { source: `
      const scope = location.origin + '::admin@example.com::live';
      localStorage.setItem('fcj-cache:mailAccounts:' + scope, JSON.stringify({
        v: 1, scope, savedAt: Date.now(),
        payload: [{ id: '${ACC_1}', email: {}, provider: 'google' }],
      }));
    ` });
  }
  await call('Page.navigate', { url: `${BASE_URL}/app/mail` });
  if (failDirectory) {
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 10000;
      const tick = () => {
        const text = document.body?.innerText ?? '';
        if (text.includes('未能读取邮件')) return resolve(true);
        if (text.includes('还没有连接邮箱') || Date.now() > deadline) {
          return reject(new Error('Directory failure must offer a retry, not an empty mailbox'));
        }
        setTimeout(tick, 50);
      };
      tick();
    })`);
    assert.equal(await evaluate(`Object.keys(localStorage).some(k => k.startsWith('fcj-cache:mailAccounts:'))`), false);
    failDirectory = false;
    await evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '重试').click()`);
  }
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 15000;
    const tick = () => {
      const text = document.body?.innerText ?? '';
      if (text.includes('Cold Inbox Thread')) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Inbox did not load: ' + text.slice(0, 300)));
      setTimeout(tick, 100);
    };
    tick();
  })`);
  if (folderMembershipAudit) {
    assert.deepEqual(await evaluate(`(async () => {
      const c = await import('/src/lib/query-client.ts');
      const r = await import('/src/features/mail/mail-read-queries.ts');
      const scope = c.getMemoryCacheScope();
      const key = (...args) => c.queryKeys.mail.threadPage(...args);
      const previous = key(scope, 'reader-a', 'thread-a', 'old', 'conversation');
      c.appQueryClient.setQueryData(previous, { pages: [{ messages: [{ id: 'first' }] },
        { messages: [{ id: 'older' }] }], pageParams: [null, 'old-page'] });
      const current = key(scope, 'reader-a', 'thread-a', 'new', 'conversation');
      const result = { pages: r.previousThreadReaderPages(current)?.pages.length,
        stillEmpty: !c.appQueryClient.getQueryData(current),
        otherScope: !r.previousThreadReaderPages(key('another-scope', 'reader-a', 'thread-a', 'new')),
        otherMailbox: !r.previousThreadReaderPages(key(scope, 'reader-b', 'thread-a', 'new')),
        otherThread: !r.previousThreadReaderPages(key(scope, 'reader-a', 'thread-b', 'new')),
        otherMode: !r.previousThreadReaderPages(key(scope, 'reader-a', 'thread-a', 'new', 'original_thread')),
        offline: r.transientMailReadError(new TypeError('offline')),
        forbidden: !r.transientMailReadError({ status: 403 }),
        missing: !r.transientMailReadError({ status: 404 }) };
      c.appQueryClient.removeQueries({ queryKey: c.queryKeys.mail.account('reader-a') });
      return result;
    })()`), { pages: 2, stillEmpty: true, otherScope: true, otherMailbox: true, otherThread: true,
      otherMode: true, offline: true, forbidden: true, missing: true });
    const until = async (expression) => {
      for (let i = 0; i < 150; i++) {
        try {
          if (await evaluate(expression)) return;
        } catch (error) {
          if (!isNavigationContextError(error)) throw error;
        }
        await wait(40);
      }
      throw new Error('Not observed: ' + expression + '; ' + await evaluate('document.body.innerText.slice(0,750)'));
    };
    const nav = async (label) => {
      const selector = '.workspace-nav-row[data-workspace-row="' + label + '"]';
      await until('Boolean(document.querySelector(' + JSON.stringify(selector) + '))');
      await evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
    };
    const row = '[data-mail-row-key="' + T_COLD + '"]';
    const clickWhen = async (selector) => until(
      '(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); if (!el || el.disabled) return false; el.click(); return true; })()'
    );
    await nav('所有邮件');
    await clickWhen(row);
    await clickWhen('[data-mail-action=archive]:not(:disabled)');
    await until('Boolean(document.querySelector(' + JSON.stringify(row) + '))');
    await until("!document.querySelector('[data-mail-action=archive]')");
    for (let i = 0; i < 60 && !archivedFixture; i++) await wait(40);
    assert.ok(archivedFixture);
    await nav('已归档');
    await clickWhen(row);
    await clickWhen('[data-mail-action=trash]:not(:disabled)');
    await nav('废纸篓');
    await clickWhen(row);
    await clickWhen('[data-mail-action=trash]:not(:disabled)');
    await until('!document.querySelector(' + JSON.stringify(row) + ')');
    await nav('收件箱');
    await until('Boolean(document.querySelector(' + JSON.stringify(row) + '))');
    await nav('已归档');
    await until('!document.querySelector(' + JSON.stringify(row) + ')');
    for (let i = 0; i < 60 && trashedFixture; i++) await wait(40);
    assert.equal(trashedFixture, false);
    assert.equal(archivedFixture, false);

    // Seed an authoritative receipt, then reload the same browser. The scope
    // must survive a document replacement, not another session or server.
    await evaluate(`(async () => {
      const c = await import('/src/lib/query-client.ts');
      const journal = await import('/src/lib/mail-receipt-journal.ts');
      journal.recordMailSentReceipt({ requestKey: 'receipt-fixture', accountId: '${ACC_1}',
        timestamp: Math.floor(Date.now()/1000), subject: 'Accepted Fixture', recipient: 'Alice',
        jobId: '00000000-0000-4000-8000-000000000099', threadId: '${T_SENT}', body: 'must not persist' },
        c.getActiveCacheScopeKey(), c.getCacheSessionGeneration());
      return true;
    })()`);
    await nav('已发送');
    await navigateDocument(call, evaluate);
    await until(`Boolean(document.querySelector('[data-mail-row-key="send-attempt:receipt-fixture"]'))`);
    assert.equal(sendRequests.length, 0);
    assert.equal(await evaluate("Object.keys(localStorage).filter(k=>k.includes('mailSentReceipts')).some(k=>localStorage.getItem(k).includes('must not persist'))"), false);
    receiptFormal = true;
    await navigateDocument(call, evaluate);
    await until(`Boolean(document.querySelector('[data-mail-row-key="${T_SENT}"]'))`);
    await until(`!document.querySelector('[data-mail-row-key="send-attempt:receipt-fixture"]')`);
    assert.equal(sendRequests.length, 0);
    console.log('Verified internal archive membership, restore into Inbox, confirmed receipt reload and canonical settlement; no send.');
    break regression;
  }
  if (sendFailureAudit) {
    const until = async (expression) => {
      for (let i = 0; i < 150; i++) {
        if (await evaluate(expression)) return;
        await wait(40);
      }
      throw new Error('Not observed: ' + expression + '; history=' + JSON.stringify(sendHistoryAccounts)
        + '; visible=' + await evaluate('document.body.innerText.slice(0,550)'));
    };
    const sentNav = '.workspace-nav-row[data-workspace-row="已发送"]';
    await until(`Boolean(document.querySelector('${sentNav} [data-mail-folder-send-failure]'))`);
    await evaluate(`document.querySelector('${sentNav}').click()`);
    const exactRow = `[data-mail-row-key="${T_SENT}"]`;
    const failedRow = `[data-mail-row-key="send-failed:${failedJob}"]`;
    await until(`document.querySelector('${exactRow}')?.dataset.mailSendFailure === '退信'`);
    await until(`document.querySelector('${failedRow}')?.dataset.mailSendFailure === '未发送'`);
    assert.equal(await evaluate("document.querySelectorAll('[data-mail-send-failure]').length"), 2);
    assert.ok(!await evaluate("document.body.innerText.includes('发送待处理')"));
    await evaluate(`document.querySelector('${failedRow}').click()`);
    await until("document.querySelector('[role=dialog]')?.innerText.includes('邮箱服务限流，邮件未发送')");
    assert.equal(await evaluate("document.querySelector('[role=dialog] ul')?.children.length"), 1);
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    await until("!document.querySelector('[role=dialog]')");
    await evaluate(`document.querySelector('${sentNav} [data-mail-folder-send-failure][role=button][title=查看发送记录]').click()`);
    await until("document.querySelector('[role=dialog] ul')?.children.length === 3");
    assert.equal(sendRequests.length, 0);
    console.log('Verified normal Sent rows, exact bounce marker, sidebar/failed-attempt indicators and no resend.');
    break regression;
  }
  if (archiveSiblingAudit) {
    const until = async (expression) => {
      for (let i = 0; i < 150; i++) {
        if (await evaluate(expression)) return;
        await wait(40);
      }
      throw new Error('Not observed: ' + expression + '; ' + await evaluate('document.body.innerText.slice(0,750)'));
    };
    await evaluate("document.querySelector('.mx-row').click()");
    const archive = '[data-mail-action=archive]:not(:disabled)';
    await until(`!!document.querySelector('${archive}')`);
    const before = inboxRequests.length;
    await evaluate(`document.querySelector('${archive}').click()`);
    await until("document.body.innerText.includes('New sibling stays in Inbox')");
    assert.ok(siblingArrived && inboxRequests.length > before);
    console.log('Verified archive re-reads the active list and presents new sibling with the same logical ID.');
    break regression;
  }
  if (process.argv.includes('--peer-clear')) {
    await evaluate(`(async () => {
      const mail = await import('/src/services/integrations/mail.ts');
      const { integrationStatuses } = await import('/src/services/integrations/connection-state.ts');
      mail.invalidateMailAccountDirectory();
      await mail.readMailAccounts();
      integrationStatuses.set('lifecycle', { integrations: [] });
    })()`);
    const before = directoryReads;
    const result = await evaluate(`(async () => {
      const mail = await import('/src/services/integrations/mail.ts');
      const { integrationStatuses } = await import('/src/services/integrations/connection-state.ts');
      const cache = await import('/src/lib/query-client.ts');
      const previous = cache.getCacheSessionGeneration();
      const generation = integrationStatuses.getGeneration();
      cache.removePersistentCacheEntries();
      const peer = new BroadcastChannel('getrich-query-sync');
      peer.postMessage({ type: 'clear' });
      peer.close();
      const deadline = Date.now() + 2000;
      while (cache.getCacheSessionGeneration() === previous) {
        if (Date.now() > deadline) throw Error('Peer clear was not received');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      integrationStatuses.set('lifecycle', { integrations: [] }, generation);
      await mail.readMailAccounts();
      return {
        retained: Boolean(integrationStatuses.getSnapshot().lifecycle),
        restored: Object.keys(localStorage).some(key => key.startsWith('fcj-cache:integrationStatuses:')),
      };
    })()`);
    assert.deepEqual({ ...result, reads: directoryReads - before }, { retained: false, restored: false, reads: 1 });
    console.log('Verified peer logout clears service caches and rejects stale integration updates.');
    break regression;
  }
  if (process.argv.includes('--directory-error')) {
    assert.ok(await evaluate(`Object.keys(localStorage).some(k => k.startsWith('fcj-cache:mailAccounts:') &&
      JSON.parse(localStorage.getItem(k)).payload.length === 2)`));
    console.log('Verified mailbox directory failure, retry and successful cache update.');
    break regression;
  }
  if (corruptDirectory) {
    const accounts = await evaluate(`JSON.parse(localStorage.getItem(
      'fcj-cache:mailAccounts:' + location.origin + '::admin@example.com::live'
    )).payload`);
    assert.deepEqual(accounts.map(a => a.email), ['alice@example.com', 'bob@example.com']);
    console.log('Verified malformed mailbox cache recovery and replacement.');
    break regression;
  }
  if (replyOptionsAudit) {
    const until = async (expression) => {
      for (let i = 0; i < 130; i++) {
        if (await evaluate(expression)) return;
        await wait(35);
      }
      throw new Error('Not observed: ' + expression + '; ' + await evaluate('document.body.innerText.slice(0,750)'));
    };
    const click = async (selector) => {
      await until(`!!document.querySelector(${JSON.stringify(selector)})`);
      await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    };
    const defaultArchive = process.argv.includes('--default-archive');
    for (const alternate of [false, true]) {
      const previousSendCount = sendRequests.length;
      const button = '[data-mail-action=reply]:not(:disabled)';
      if (!await evaluate(`!!document.querySelector('${button}')`)) {
        await click('.mx-row');
        await until(`!!document.querySelector('${button},.mx-thread-trigger')`);
        if (!await evaluate(`!!document.querySelector('${button}')`)) await click('.mx-thread-trigger');
      }
      await click(button);
      const modal = '.mx-mail-compose-dialog[data-open]';
      const editor = modal + ' [contenteditable=true]';
      const send = modal + ' button[type=submit]:not(:disabled)';
      await until(`!!document.querySelector('${editor}')`);
      await evaluate(`document.querySelector('${editor}').focus()`);
      await call('Input.insertText', { text: 'Reply and archive fixture' });
      await until(`document.querySelector('${send}')?.textContent.trim() === '${defaultArchive ? '发送并归档' : '发送'}'`);
      if (alternate) {
        await click(modal + ' button[aria-label="更多发送选项"]');
        const option = `[...document.querySelectorAll('[role=menuitem]')].find(el => el.textContent.trim() === '${defaultArchive ? '发送' : '发送并归档'}')`;
        await until(`Boolean(${option})`);
        await evaluate(`(${option}).click()`);
      } else {
        await click(send);
      }
      await until(`!document.querySelector('${modal}')`);
      // Closing the composer precedes the async POST reaching the fixture.
      for (let i = 0; i < 100 && sendRequests.length === previousSendCount; i++) await wait(30);
      assert.equal(sendRequests.length, previousSendCount + 1);
      const sent = sendRequests.at(-1);
      assert.equal(sent.kind, 'reply');
      assert.equal(sent.archiveAfterSend === true, alternate ? !defaultArchive : defaultArchive);
      if (sent.archiveAfterSend && process.argv.includes('--archive-failure')) {
        await until("[...document.querySelectorAll('[data-sonner-toast] [data-placement=corner]')].some(el => el.textContent.includes('发送已受理，归档未完成') && el.textContent.includes('无须重新发送'))");
      } else {
        // The confirmed result invalidates this thread's compose source.
        await until("[...document.querySelectorAll('[data-event=mailSent][data-placement=top]')].some(el => el.textContent.includes('已受理'))");
      }
    }
    assert.equal(sendRequests.length, 2);
    assert.equal(composeOriginalReads, 2, 'one compose-source read per reply even while typing');
    console.log('Verified both reply actions, their per-send archive flags, and warning handling.');
    break regression;
  }
  if (process.argv.includes('--inbox-classification')) {
    const labels = () => evaluate(`[...document.querySelectorAll('nav[aria-label="邮箱导航"] .workspace-nav-label')].map(e => e.textContent)`);
    assert.deepEqual(await labels(), [
      '重要', '其他', '收藏', '草稿', '已发送', '定时发送', '提醒',
      '所有邮件', '已归档', '垃圾邮件', '废纸篓',
    ]);
    const select = (label) => evaluate(`[...document.querySelectorAll('nav[aria-label="邮箱导航"] button')].find(e => e.querySelector('.workspace-nav-label')?.textContent === ${JSON.stringify(label)})?.click()`);
    for (const [label, subject, view] of [
      ['重要', 'Important inbox fixture', 'important'],
      ['其他', 'Other inbox fixture', 'other'],
      ['所有邮件', 'Cold Inbox Thread', 'all'],
    ]) {
      await select(label);
      for (let n = 0; n < 120; n++) {
        if (await evaluate(`document.body.innerText.includes(${JSON.stringify(subject)})`)) break;
        if (n === 119) throw new Error('Missing inbox fixture: ' + subject);
        await wait(30);
      }
      assert.ok(inboxRequests.some((request) => request.view === view));
    }
    assert.ok(!inboxRequests.some(({view}) => view === 'inbox' || view === 'unread'));
    assert.equal(await evaluate(`[...document.querySelectorAll('.workspace-nav-row')].find(row => row.querySelector('.workspace-nav-label')?.textContent === '重要')?.querySelector('.workspace-nav-count')?.textContent`), '7');
    console.log('Sidebar order, Gmail partition endpoints, Important badge and custom All Mail view verified.');
    break regression;
  }
  if (process.argv.includes('--contact-avatars')) {
    const selector = '.mx-account-trigger[aria-label*="alice@example.com"] [data-slot=avatar]';
    const card = 'document.querySelector(' + JSON.stringify(selector) + ')';
    for (let i = 0; i < 100; i++) {
      if (await evaluate(card + "?.querySelector('img')?.naturalWidth === 1")) break;
      await wait(50);
    }
    assert.equal(await evaluate(card + "?.querySelector('img')?.naturalWidth"), 1);
    assert.equal(await evaluate(card + "?.querySelector('img')?.referrerPolicy"), 'no-referrer');
    await evaluate(card + ".closest('button').click()");
    for (let i = 0; i < 100; i++) {
      if (await evaluate("document.querySelectorAll('[role=menu] [data-slot=avatar]').length >= 2")) break;
      await wait(50);
    }
    assert.ok(await evaluate("document.querySelectorAll('[role=menu] [data-slot=avatar]').length >= 2"));
    console.log('Mail account and switcher use shared contact avatars.');
    break regression;
  }
  if (process.argv.includes('--row-layout')) {
    async function waitFor(expression) {
      for (let n = 0; n < 100; n++) {
        if (await evaluate(expression)) return;
        await wait(40);
      }
      throw new Error('Fixture assertion timed out: ' + expression);
    }
    const fixtureRow = '[data-mail-row-key="' + T_COLD + '"]';
    const allMailRow = `[...document.querySelectorAll('.workspace-nav-row')].find(
      (row) => row.querySelector('.workspace-nav-label')?.textContent === '所有邮件'
    )`;
    await waitFor(`Boolean(${allMailRow})`);
    for (let n = 0; n < 100 && !mailTotalRequests; n++) await wait(40);
    assert.ok(mailTotalRequests, 'The sidebar must request the all-mail count');
    // Mailbox totals are not unread badges. Verify both the visible unread count and the unbadged archive.
    await waitFor(`document.querySelector('[data-workspace-row="收件箱"] .workspace-nav-count')?.textContent === '3'`);
    assert.equal(await evaluate(`(${allMailRow}).querySelector('.workspace-nav-count') === null`), true);
    await waitFor(`document.querySelector(${JSON.stringify(fixtureRow + ' .mx-from')})?.textContent.trim() === 'Customer With A Very Long Name → 我'`);
    await waitFor(`Boolean(document.querySelector('.mx-account-trigger img')?.naturalWidth)`);
    // The list toolbar shows live sync status while syncing and a refresh
    // action when idle. The last-sync timestamp belongs to mailbox details.
    await waitFor(`Boolean(document.querySelector('.mx-toolbar button[aria-label="刷新 alice@example.com"]'))`);
    await waitFor(`Boolean(document.querySelector('.mx-group[data-mail-following-group]'))`);
    const dateGroupSpacing = await evaluate(`[...document.querySelectorAll('.mx-group')].slice(0, 2).map((group) => getComputedStyle(group).paddingBlockStart)`);
    assert.deepEqual(dateGroupSpacing, ['0px', '12px']);
    const navigateHighlight = await evaluate(`(() => {
      const current = document.querySelector('.workspace-nav-row[aria-current="page"]');
      const another = [...document.querySelectorAll('.workspace-nav-row:not([aria-current]):enabled')][0];
      const active = getComputedStyle(current).backgroundColor;
      const hover = another.getBoundingClientRect();
      const probe = document.createElement('i');
      probe.style.backgroundColor = 'var(--surface-row-current)';
      document.body.append(probe);
      const expected = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return {active, expected, x: hover.left + hover.width / 2, y: hover.top + hover.height / 2};
    })()`);
    assert.equal(navigateHighlight.active, navigateHighlight.expected);
    await call('Input.dispatchMouseEvent', {type:'mouseMoved',x:navigateHighlight.x,y:navigateHighlight.y});
    const hover = await evaluate(`(() => {
      const item = document.querySelector('.workspace-nav-row:hover');
      const probe = document.createElement('i');
      probe.style.backgroundColor = 'var(--surface-row-hover)';
      document.body.append(probe);
      const expected = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return {actual: getComputedStyle(item).backgroundColor, expected, motion: getComputedStyle(item).transitionDuration, movingRows: document.querySelectorAll('.workspace-row-list .list-glide').length};
    })()`);
    assert.equal(hover.actual, hover.expected);
    assert.notEqual(hover.actual, navigateHighlight.active);
    assert.equal(hover.motion, '0s');
    assert.equal(hover.movingRows, 0);
    const measure = `(() => {
      const row = document.querySelector(${JSON.stringify(fixtureRow)});
      const [person, content, end] = [...row.querySelectorAll('.mx-from,.mx-msg,.mx-end')].map((node) => node.getBoundingClientRect());
      const name = row.querySelector('.mx-from-name');
      const direction = row.querySelector('.mx-from-direction');
      const columns = row.querySelector('.mx-row-columns');
      const structure = columns.children.length === 3 && row.querySelector('.mx-row-icon')?.parentElement === row;
      const gap = Number.parseFloat(getComputedStyle(columns).columnGap);
      const entry = row.closest('.mx-row-entry');
      const dot = entry.querySelector('.mx-dot');
      const icon = row.querySelector('.mx-row-icon').getBoundingClientRect();
      const self = row.querySelector('.mx-from-self');
      const matchingColor = getComputedStyle(self).color === getComputedStyle(dot).backgroundColor;
      const dotToIcon = icon.left - dot.getBoundingClientRect().right;
      const iconToName = person.left - icon.right;
      return { structure, gap, rowSpacing: Number.parseFloat(getComputedStyle(entry).borderBlockEndWidth), matchingColor, dotToIcon, iconToName, left: content.left - person.right, right: end.left - content.right, width: person.width, height: row.getBoundingClientRect().height, overflowing: row.scrollWidth > row.clientWidth + 1, truncatesName: name.scrollWidth > name.clientWidth && getComputedStyle(name).textOverflow === 'ellipsis', keepsDirection: direction.getBoundingClientRect().right <= person.right + 1 };
    })()`;
    const wide = await evaluate(measure);
    await call('Emulation.setDeviceMetricsOverride', { width: 680, height: 820, deviceScaleFactor: 1, mobile: false });
    await wait(250);
    const narrow = await evaluate(measure);
    for (const viewport of [wide, narrow]) {
      assert.equal(viewport.structure, true);
      assert.equal(viewport.matchingColor, true);
      assert.ok(viewport.dotToIcon >= 8, JSON.stringify(viewport));
      assert.equal(viewport.gap, 32);
      assert.equal(viewport.rowSpacing, 6);
      assert.equal(viewport.left, 32, JSON.stringify(viewport));
      assert.equal(viewport.right, 32, JSON.stringify(viewport));
      assert.ok(viewport.truncatesName && viewport.keepsDirection, JSON.stringify(viewport));
      assert.equal(viewport.overflowing, false);
    }
    assert.equal(wide.iconToName, 9);
    assert.equal(narrow.iconToName, 6);
    assert.equal(wide.width, 104);
    assert.equal(narrow.width, 88);
    const didScrollWithoutPinning = await evaluate(`(async () => {
      const list = document.querySelector('.mx-message-list.workspace-row-list');
      const heading = list.querySelector('.mx-group h2');
      const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      list.style.maxBlockSize = '64px';
      list.scrollTop = 0;
      await nextFrame();
      const before = heading.getBoundingClientRect().top;
      const clearAtTop = getComputedStyle(list).maskImage === 'none';
      list.scrollTop = 36;
      await nextFrame();
      const follows = list.scrollTop > 0 && Math.abs(before - heading.getBoundingClientRect().top - list.scrollTop) < 1;
      const fades = getComputedStyle(list).maskImage.includes('linear-gradient');
      list.scrollTop = 0;
      list.style.removeProperty('max-block-size');
      await nextFrame();
      return follows && clearAtTop && fades && getComputedStyle(list).maskImage === 'none';
    })()`);
    assert.equal(didScrollWithoutPinning, true);
    const beforeRefresh = inboxRequests.length;
    await evaluate(`document.querySelector('button[aria-label="刷新 alice@example.com"]')?.click()`);
    for (let n = 0; n < 40 && inboxRequests.length === beforeRefresh; n++) await wait(25);
    assert.ok(inboxRequests.length > beforeRefresh, 'Refresh button must reload the list');
    await evaluate(`[...document.querySelectorAll('a,button')].find((el) => el.textContent.trim() === '已发送')?.click()`);
    await waitFor(`document.querySelector('.mx-from')?.textContent.trim() === '我 → Customer'`);
    console.log(JSON.stringify({ wide, narrow, avatar: true, refreshControl: true, incoming: true, outgoing: true, unreadBadge: true }));
    break regression;
  }
  const initialCount = inboxRequests.filter((r) => r.account === ACC_1 && (r.view === 'inbox' || r.view === 'all')).length;
  assert.ok(initialCount >= 1 && initialCount <= 2, 'Expected 1 initial inbox request (plus optional auto-fill page 2), got ' + initialCount);

  // 1. Pagination (wait for auto-fill or click Load More if still needed)
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const tick = () => {
      if (document.body.innerText.includes('Page 2 Thread')) return resolve(true);
      const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('加载更多'));
      if (btn && !btn.disabled) btn.click();
      if (Date.now() > deadline) return reject(new Error('Page 2 did not load'));
      setTimeout(tick, 50);
    };
    tick();
  })`);

  // 2. Folder round-trip & hot cache timing + zero duplicate request check
  await evaluate(`(() => {
    const link = [...document.querySelectorAll('a,button')].find((el) => el.textContent?.trim() === '收藏');
    if (!link) throw new Error('Starred nav missing');
    link.click();
  })()`);
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const tick = () => {
      if (document.body.innerText.includes('Starred Thread')) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Starred did not load'));
      setTimeout(tick, 50);
    };
    tick();
  })`);

  const beforeHotCount = inboxRequests.filter((r) => r.account === ACC_1 && r.view === 'inbox').length;
  const hotStart = performance.now();
  await evaluate(`(() => {
    const link = [...document.querySelectorAll('a,button')].find((el) => el.querySelector('.workspace-nav-label')?.textContent === '收件箱');
    if (!link) throw new Error('Inbox nav missing');
    link.click();
  })()`);
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 3000;
    const tick = () => {
      if (document.body.innerText.includes('Cold Inbox Thread') && document.body.innerText.includes('Page 2 Thread')) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Cached inbox did not restore'));
      setTimeout(tick, 10);
    };
    tick();
  })`);
  const hotSwitchMs = Math.round((performance.now() - hotStart) * 100) / 100;
  const afterHotCount = inboxRequests.filter((r) => r.account === ACC_1 && r.view === 'inbox').length;
  assert.equal(afterHotCount, beforeHotCount, 'Hot cache switch must fire 0 duplicate inbox requests');

  // 3. Slow network + out-of-order response check (Starred delayed, Sent fast)
  slowStarredMs = 500;
  await evaluate(`(() => {
    const s = [...document.querySelectorAll('a,button')].find((el) => el.textContent?.trim() === '收藏');
    const o = [...document.querySelectorAll('a,button')].find((el) => el.textContent?.trim() === '已发送');
    s?.click();
    setTimeout(() => o?.click(), 30);
  })()`);
  await wait(700);
  const textAfterRace = await evaluate(`document.body.innerText`);
  assert.ok(textAfterRace.includes('Sent Thread') && !textAfterRace.includes('Starred Thread'), 'Out-of-order stale response must not overwrite Sent view');

  // 4. Composer -> durable send -> undo cancel -> resend -> send_unconfirmed DOM check
  await evaluate(`(() => {
    const composeBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '写邮件');
    if (!composeBtn) throw new Error('Compose button missing');
    composeBtn.click();
  })()`);
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 8000;
    const tick = () => {
      if (document.querySelector('.mx-compose-address-row input') && document.querySelector('[contenteditable="true"]')) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Composer did not open'));
      setTimeout(tick, 30);
    };
    tick();
  })`);
  await evaluate(`(() => {
    const setVal = (el, val) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const toInput = document.querySelector('.mx-compose-address-row input');
    if (!toInput) throw new Error('To input missing');
    setVal(toInput, 'to@example.com');
    toInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const subj = document.querySelector('input[placeholder*="主题"]');
    if (!subj) throw new Error('Subject input missing');
    setVal(subj, 'Durable Send Test');
    const body = document.querySelector('[contenteditable="true"]');
    if (!body) throw new Error('Body editor missing');
    body.focus();
  })()`);
  await call('Input.insertText', { text: 'Hello from browser test' });
  await wait(100);
  await evaluate(`(() => {
    const sendBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '发送');
    if (!sendBtn) throw new Error('Send button missing');
    sendBtn.click();
  })()`);
  if (admissionAudit) {
    const waitFor = condition => evaluate(`new Promise((resolve,reject) => {
      const deadline = Date.now() + 8000;
      const tick = () => {
        if (${condition}) return resolve(true);
        if (Date.now() > deadline) return reject(new Error('Admission evidence not observed: ' + document.body.innerText.slice(0,1200)));
        setTimeout(tick, 50);
      };
      tick();
    })`);
    const btn = label => `[...document.querySelectorAll('button,a')].find(b => b.textContent?.trim() === ${JSON.stringify(label)})`;
    const subject = `document.querySelector('input[placeholder*="主题"]')`;
    const nav = cell => `[...document.querySelectorAll('a,button')].find(b => b.querySelector('.workspace-nav-label')?.textContent === ${JSON.stringify(cell)})`;
    const row = `document.querySelector('[data-mail-row-key][aria-label$="Durable Send Test"]')`;
    const durableDraft = () => evaluate(`new Promise((resolve,reject)=>{
      const open=indexedDB.open('getrich-mail-drafts');
      open.onerror=()=>reject(open.error);
      open.onsuccess=()=>{
        const db=open.result;
        const request=db.transaction('drafts','readonly').objectStore('drafts').getAll();
        request.onerror=()=>{db.close();reject(request.error);};
        request.onsuccess=()=>{
          db.close();
          const matching=request.result.filter(row=>row.composer.draft.name==='Durable Send Test');
          resolve(matching.map(row=>({temporary:!!row.temporary,requestKey:row.composer.retryPayload?.requestKey ?? null,body:row.composer.draft.body})));
        };
      };
    })`);
    if (admissionAudit === 'proof') {
      await waitFor("document.body.innerText.includes('邮箱授权已失效') && document.body.innerText.includes('邮箱授权失效或权限不足') && document.body.innerText.includes('草稿已保留')");
      const saved = await durableDraft();
      assert.equal(saved.length, 1);
      assert.equal(saved[0].temporary, false, 'Rejected send must leave a visible, formal draft');
      assert.equal(saved[0].requestKey, null, 'Only proven rejection may release the checkpoint');
      assert.ok(saved[0].body.includes('Hello from browser test'));
      const reconnect = `document.querySelector('a[href="/app/settings/mail"][aria-label="重新授权"]')`;
      await waitFor(`!!${reconnect}`);
      if (process.argv.includes('--admission-reopen')) {
        await evaluate("history.pushState(null, '', '/app/home'); window.dispatchEvent(new Event('workspace:navigate'))");
        await waitFor("location.pathname === '/app/home' && !document.querySelector('.mx-nav')");
        await evaluate(`${btn('打开草稿')}.click()`);
        await waitFor(`location.search === '?tab=drafts' && ${subject}?.value === 'Durable Send Test' && !!${btn('发送')}`);
        assert.ok((await evaluate('document.body.innerText')).includes('Hello from browser test'));
      } else {
        await evaluate(`${reconnect}.click()`);
        await waitFor("location.pathname === '/app/settings/mail'");
      }
      await navigateDocument(call, evaluate, BASE_URL + '/app/mail?tab=drafts');
      await waitFor(`!!${row}`);
      await evaluate(`${row}.click()`);
      await waitFor(`${subject}?.value === 'Durable Send Test' && !${subject}.matches(':disabled') && !${subject}.closest('fieldset').inert && !!${btn('发送')}`);
      assert.ok((await evaluate('document.body.innerText')).includes('Hello from browser test'));
      assert.equal(admissionStatusReads.length, 0, 'Definite admission rejection must not start uncertain-send recovery');
    } else {
      await waitFor("document.body.innerText.includes('暂未确认邮件已发送')");
      assert.equal(admissionStatusReads[0], sendRequests[0].requestKey, 'Unknown POST outcome must query its original request key');
      const saved = await durableDraft();
      assert.equal(saved.length, 1);
      assert.equal(saved[0].temporary, false, 'Submitted but uncertain send must leave a visible draft');
      assert.equal(saved[0].requestKey, sendRequests[0].requestKey, 'An ordinary provider error cannot release the checkpoint');
      assert.ok(saved[0].body.includes('Hello from browser test'));
      const reads = admissionStatusReads.length;
      await waitFor(`!!${btn('立即查看状态')}`);
      await evaluate(`${btn('立即查看状态')}.click()`);
      await waitFor("document.body.innerText.includes('发送结果需人工核对') && document.body.innerText.includes('自动核对已结束') && document.body.innerText.includes('不要再次发送')");
      assert.ok(admissionStatusReads.length > reads, 'Manual status wake must issue a read of the existing attempt');
      // The top status card exits while the permanent corner alert enters.
      await waitFor(`!!document.querySelector('[data-event="mailSendFailed"][data-placement="corner"]') && !${btn('立即查看状态')}`);
      assert.ok(!await evaluate(`!!${btn('立即查看状态')}`), 'Terminal state must not offer another automatic status wake');
      assert.ok(await evaluate(`!!${btn('查看发送记录')}`), 'Terminal state must offer read-only send history');
      assert.ok(!await evaluate(`!!${btn('打开草稿')}`), 'Unproven rejection must not restore an editable draft');
      await evaluate(`${nav('草稿')}.click()`);
      await waitFor(`!!${row}`);
      await evaluate(`${row}.click()`);
      await waitFor(`${subject}?.value === 'Durable Send Test' && ${subject}.matches(':disabled') && ${subject}.closest('fieldset').inert && !!${btn('查看发送状态')} && !${btn('发送')}`);
    }
    assert.equal(sendRequests.length, 1, 'Admission evidence must never issue a second send');
    assert.deepEqual(admissionReleaseRequests, []);
    assert.deepEqual(cancelRequests, []);
    console.log('Verified protocol-4 provider_auth admission evidence:', admissionAudit);
    break regression;
  }
  if (noUndo) {
    // A zero-delay send still returns a job when the backend queue is enabled.
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const tick = () => {
        if (document.body.innerText.includes('暂未确认邮件已发送')) return resolve(true);
        if (Date.now() > deadline) return reject(new Error('Queued send status was not handled: ' + document.body.innerText.slice(0, 900)));
        setTimeout(tick, 30);
      };
      tick();
    })`);
    assert.equal(sendRequests.length, 1);
    assert.equal(sendRequests[0].delaySeconds, 0);
    assert.equal(sendPollCount, 1);
    const text = await evaluate('document.body.innerText');
    assert.ok(text.includes('系统将继续在后台检查状态，不会重新提交邮件。'));
    assert.ok(!text.includes('邮箱服务已受理') && !text.includes('等待发送'));
    confirmedAtProvider = true;
    await wait(1500);
    assert.equal(sendPollCount, 1, 'Zero-delay unconfirmed send must not poll at foreground cadence');
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 38000;
      const tick = () => {
        if (document.body.innerText.includes('Confirmed Thread')) return resolve(true);
        if (Date.now() > deadline) return reject(new Error('Background wake did not confirm the original send'));
        setTimeout(tick, 100);
      };
      tick();
    })`);
    assert.equal(sendRequests.length, 1, 'Background confirmation must never dispatch a new send');
    assert.equal(sendPollCount, 2, 'Background confirmation should reconcile the existing job once');
    console.log('Verified zero-delay queue polling, unconfirmed state and autonomous background reconciliation.');
    break regression;
  }
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const tick = () => {
      if ([...document.querySelectorAll('[data-sonner-toast] [data-placement=top]')].some(el =>
        el.textContent.includes('等待发送') && el.textContent.includes('撤销发送') && /[1-5] *秒/.test(el.textContent))) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Undo toast did not appear: ' + document.body.innerText.slice(0, 400)));
      setTimeout(tick, 30);
    };
    tick();
  })`);
  assert.equal(sendRequests.length, 1, 'Send must immediately persist job to server');
  assert.equal(sendRequests[0].delaySeconds, 5, 'Send must pass server-side undo delaySeconds');

  // Click Undo
  await evaluate(`(() => {
    const undoBtn = [...document.querySelectorAll('[data-placement=top] button')].find((b) => b.textContent?.trim() === '撤销发送');
    if (!undoBtn) throw new Error('Undo button missing');
    undoBtn.click();
  })()`);
  await wait(400);
  if (cancelRequests.length !== 1) {
    throw new Error('Cancel was not called! cancelRequests=' + JSON.stringify(cancelRequests) + ' sendPollCount=' + sendPollCount);
  }
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const tick = () => {
      const subj = document.querySelector('input[placeholder*="主题"]');
      if (subj && subj.value === 'Durable Send Test') return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Draft did not restore after undo; body=' + document.body.innerText.slice(0, 400)));
      setTimeout(tick, 30);
    };
    tick();
  })`);

  // Re-send and verify unconfirmed state never claims success
  await evaluate(`(() => {
    const sendBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '发送');
    if (!sendBtn) throw new Error('Send button missing on resend');
    sendBtn.click();
  })()`);
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 8000;
    const tick = () => {
      if (document.body.innerText.includes('暂未确认邮件已发送')) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Unconfirmed toast did not appear'));
      setTimeout(tick, 50);
    };
    tick();
  })`);
  const bodyAfterUnconfirmed = await evaluate(`document.body.innerText`);
  assert.ok(!bodyAfterUnconfirmed.includes('邮箱服务已受理'), 'Unconfirmed send must never display success');

  // Confirm the same send via an explicit wake of the read-only background reconciliation.
  const sentReads = () => inboxRequests.filter((r) => r.account === ACC_1 && r.view === 'sent').length;
  const beforeConfirmation = sentReads();
  const readsBeforeWake = sendPollCount;
  // The unknown outcome must enter the low-frequency watcher; it must not spin
  // at the foreground 700ms cadence or dispatch another POST.
  await wait(1500);
  assert.equal(sendPollCount, readsBeforeWake, 'Background confirmation must not keep the foreground polling cadence');
  assert.equal(sendRequests.length, 2);
  confirmedAtProvider = true;
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const button = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
    button('立即查看状态').click();
    const tick = () => {
      if (document.body.innerText.includes('Confirmed Thread')) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Sent folder did not refresh after confirmation'));
      setTimeout(tick, 30);
    };
    tick();
  })`);
  await wait(300);
  assert.equal(sendRequests.length, 2, 'Status check must reconcile without issuing a duplicate POST');
  assert.ok(sendRequests[1].requestKey);
  assert.equal(sentReads() - beforeConfirmation, 1, 'Each confirmed send must refresh the active folder once');

  // 5. Virtualized rendering check with 1,000 native inbox items.
  const waitForBulkInbox = () => evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const tick = () => {
      if (document.body.innerText.includes(${JSON.stringify(bulkSubject + ' 0')})) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('1000-item list did not render: ${bulkSubject}'));
      setTimeout(tick, 30);
    };
    tick();
  })`);
  bulkSubject = 'Bulk Thread';
  await evaluate(`(() => {
    const link = [...document.querySelectorAll('a,button')].find((el) => el.querySelector('.workspace-nav-label')?.textContent === '所有邮件');
    if (!link) throw new Error('All mail nav missing');
    link.click();
  })()`);
  // The confirmed send invalidated this folder. Do not cancel its automatic refetch.
  await waitForBulkInbox();
  bulkSubject = 'Refreshed Thread';
  await evaluate(`(() => {
    const refresh = document.querySelector('button[aria-label="刷新 alice@example.com"]');
    if (!refresh) throw new Error('Inbox refresh control missing');
    refresh.click();
  })()`);
  await waitForBulkInbox();
  const domRowCount1000 = await evaluate(`document.querySelectorAll('[data-index]').length`);
  assert.ok(domRowCount1000 > 0 && domRowCount1000 < 100, 'Expected bounded virtualized DOM rows for 1,000 items, got ' + domRowCount1000);

  console.log(JSON.stringify({
    ok: true,
    hotSwitchMs,
    duplicateRequestsOnHotSwitch: afterHotCount - beforeHotCount,
    sentReadsAfterConfirmation: sentReads() - beforeConfirmation,
    totalInboxRequests: inboxRequests.length,
    sendRequests: sendRequests.length,
    cancelRequests: cancelRequests.length,
    sendPollCount,
    domRowCount1000,
  }));
} catch (error) {
  testFailed = true;
  throw error;
} finally {
  try {
    // Assertions may finish while a foreground refetch is replying over CDP.
    // Drain admitted fixture replies before closing the WebSocket.
    await fixtureTasks.drain();
  } catch (error) {
    if (!testFailed) throw error;
    console.error('Additional fixture failure during cleanup:', error);
  } finally {
    try { await browser?.close(); } finally { vite?.kill('SIGKILL'); }
  }
}
process.exit(0);
