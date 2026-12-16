import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const PORT = 4189;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const folder = await mkdtemp(join(tmpdir(), 'getrich-mail-p2-'));
const ACC_1 = '1'.repeat(64);
const ACC_2 = '2'.repeat(64);
const CURSOR_P2 = 'c'.repeat(64);
const T_COLD = 'a'.repeat(64);
const T_PAGE2 = 'b'.repeat(64);
const T_STARRED = 'd'.repeat(64);
const T_SENT = 'e'.repeat(64);
const T_ACC2 = 'f'.repeat(64);

const vite = spawn(
  'npm',
  ['run', 'dev', '--workspace', '@getrich/frontend', '--', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'],
  {
    env: { ...process.env, GETRICH_PRODUCTION_BUILD: '1', FACAI_ACCOUNT_API_BUILD: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);

let viteReady = false;
for (let i = 0; i < 60; i++) {
  try {
    const res = await fetch(`${BASE_URL}/`);
    if (res.ok) {
      viteReady = true;
      break;
    }
  } catch {
    await wait(200);
  }
}
if (!viteReady) {
  vite.kill('SIGKILL');
  throw new Error('Vite dev server failed to start on ' + BASE_URL);
}

const chrome = spawn(
  process.env.CHROME_BINARY ||
    (process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : 'chromium'),
  [
    '--headless',
    '--no-first-run',
    '--no-proxy-server',
    '--disable-background-networking',
    '--remote-debugging-port=0',
    '--user-data-dir=' + folder,
    'about:blank',
  ],
  { stdio: 'ignore' },
);

const noUndo = process.argv.includes('--no-undo');
let ws;
regression: try {
  let dev;
  for (let n = 0; n < 50; n++) {
    try {
      dev = (await readFile(join(folder, 'DevToolsActivePort'), 'utf8')).split('\n')[0];
      break;
    } catch {
      await wait(100);
    }
  }
  const [page] = await fetch(`http://127.0.0.1:${dev}/json/list`).then((r) => r.json());
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok, fail) => {
    ws.addEventListener('open', ok, { once: true });
    ws.addEventListener('error', fail, { once: true });
  });

  let id = 0;
  const listeners = new Set();
  ws.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data);
    for (const fn of listeners) fn(msg);
  });
  const call = (method, params = {}) =>
    new Promise((ok, fail) => {
      const seq = ++id;
      const read = (msg) => {
        if (msg.id !== seq) return;
        listeners.delete(read);
        if (msg.error) fail(msg.error);
        else ok(msg.result);
      };
      listeners.add(read);
      ws.send(JSON.stringify({ id: seq, method, params }));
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
  const cancelRequests = [];
  let sendPollCount = 0;
  let retryConfirmed = false;
  let archiveShouldFail = true;
  let slowStarredMs = 0;

  await call('Page.enable');
  await call('Fetch.enable', { patterns: [{ urlPattern: `${BASE_URL}/api/*` }] });

  listeners.add(async (msg) => {
    if (msg.method !== 'Fetch.requestPaused') return;
    const { requestId, request } = msg.params;
    const url = new URL(request.url);
    const path = url.pathname;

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
        providers: [
          { providerId: 'nylas', enabled: true, configured: true, health: 'healthy', connectedAccounts: 2 },
          { providerId: 'zernio', enabled: false, configured: false, health: 'disabled', connectedAccounts: 0 },
          { providerId: 'frankfurter', enabled: true, configured: true, health: 'healthy', connectedAccounts: 0 },
        ],
      });
    }
    if (path === '/api/account/mail-preferences') {
      return reply(200, {
        mailRemoteImagesEnabled: false,
        mailRemoteImagesMode: 'manual',
        mailOpenTrackingEnabled: false,
        mailBlockTrackersEnabled: true,
        mailNotificationsEnabled: true,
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
        mailAutoArchiveOnSend: true,
        mailBlockedSenders: [],
      });
    }
    if (path === '/api/integrations/nylas/status') {
      return reply(200, {
        configured: true,
        enabled: true,
        syncEnabled: false,
        trackingEnabled: false,
        webhookEnabled: false,
        connected: true,
        accountCount: 2,
        health: 'healthy',
      });
    }
    if (path === '/api/integrations/nylas/mail/accounts') {
      return reply(200, {
        accounts: [
          { id: ACC_1, email: 'alice@example.com', provider: 'google', canWrite: true, canTrack: false, aliases: [] },
          { id: ACC_2, email: 'bob@example.com', provider: 'google', canWrite: true, canTrack: false, aliases: [] },
        ],
      });
    }
    if (path === '/api/integrations/nylas/mail/unread-count') {
      return reply(200, { unreadCount: 3 });
    }
    if (path === '/api/integrations/nylas/mail/total') {
      return reply(200, { totalCount: 12 });
    }
    if (path === '/api/integrations/nylas/mail/inbox') {
      const account = url.searchParams.get('account') || ACC_1;
      const view = url.searchParams.get('view') || 'inbox';
      const cursor = url.searchParams.get('cursor') || '';
      inboxRequests.push({ account, view, cursor });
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
      if (view === 'all') {
        const bulk = Array.from({ length: 1000 }, (_, i) => ({
          id: i.toString(16).padStart(64, '0'),
          subject: `Bulk Thread ${i}`,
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
          threads: [{ id: T_SENT, subject: retryConfirmed ? 'Confirmed Thread' : 'Sent Thread', snippet: 'Sent', unread: false, starred: false, hasAttachments: false, timestamp: 1700000300, count: 1, participants: [{ name: 'Out', email: 'out@example.com' }] }],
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
        threads: [{ id: T_COLD, subject: 'Cold Inbox Thread', snippet: 'First Page', unread: true, starred: false, hasAttachments: false, timestamp: 1700000090, count: 1, participants: [{ name: 'One', email: 'one@example.com' }] }],
        nextCursor: CURSOR_P2,
      });
    }
    if (path === '/api/integrations/nylas/mail/archive') {
      await wait(80);
      if (archiveShouldFail) {
        return reply(500, { error: 'provider_unavailable' });
      }
      return reply(200, { archived: true });
    }
    if (path === '/api/integrations/nylas/mail/send') {
      const body = request.postData ? JSON.parse(request.postData) : {};
      sendRequests.push(body);
      if (sendRequests.length === 3) {
        retryConfirmed = true;
        return reply(200, { sent: true });
      }
      return reply(200, { sent: false, jobId: '00000000-0000-0000-0000-000000000099', state: 'pending' });
    }
    if (path === '/api/integrations/nylas/mail/send/00000000-0000-0000-0000-000000000099/cancel') {
      cancelRequests.push(path);
      return reply(200, { jobId: '00000000-0000-0000-0000-000000000099', cancelled: true, state: 'cancelled' });
    }
    if (path === '/api/integrations/nylas/mail/send/00000000-0000-0000-0000-000000000099') {
      sendPollCount += 1;
      return reply(200, {
        jobId: '00000000-0000-0000-0000-000000000099',
        state: 'unconfirmed',
        errorCode: 'send_unconfirmed',
      });
    }
    return reply(200, {});
  });

  await call('Page.navigate', { url: `${BASE_URL}/app/mail` });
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
  const initialCount = inboxRequests.filter((r) => r.account === ACC_1 && r.view === 'inbox').length;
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
    const link = [...document.querySelectorAll('a,button')].find((el) => el.textContent?.trim().startsWith('收件箱'));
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
  if (noUndo) {
    // A zero-delay send still returns a job when the backend queue is enabled.
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const tick = () => {
        if (document.body.innerText.includes('继续处理')) return resolve(true);
        if (Date.now() > deadline) return reject(new Error('Queued send status was not handled'));
        setTimeout(tick, 30);
      };
      tick();
    })`);
    assert.equal(sendRequests.length, 1);
    assert.equal(sendRequests[0].delaySeconds, 0);
    assert.equal(sendPollCount, 1);
    const text = await evaluate('document.body.innerText');
    assert.ok(text.includes('未能确认发送结果'));
    assert.ok(!text.includes('已成功发送') && !text.includes('等待发送'));
    console.log('Verified zero-delay queue polling and unconfirmed delivery.');
    break regression;
  }
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const tick = () => {
      if (document.body.innerText.includes('等待发送') && document.body.innerText.includes('撤销')) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Undo toast did not appear: ' + document.body.innerText.slice(0, 400)));
      setTimeout(tick, 30);
    };
    tick();
  })`);
  assert.equal(sendRequests.length, 1, 'Send must immediately persist job to server');
  assert.equal(sendRequests[0].delaySeconds, 5, 'Send must pass server-side undo delaySeconds');

  // Click Undo
  await evaluate(`(() => {
    const undoBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === '撤销');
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
      if (document.body.innerText.includes('未能确认发送结果')) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Unconfirmed toast did not appear'));
      setTimeout(tick, 50);
    };
    tick();
  })`);
  const bodyAfterUnconfirmed = await evaluate(`document.body.innerText`);
  assert.ok(!bodyAfterUnconfirmed.includes('已成功发送'), 'Unconfirmed send must never display success');

  // Confirm the same send on retry. Rendering the refreshed result must not start another read.
  const sentReads = () => inboxRequests.filter((r) => r.account === ACC_1 && r.view === 'sent').length;
  const beforeConfirmation = sentReads();
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const button = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
    button('继续处理').click();
    let submitted = false;
    const tick = () => {
      const send = button('发送');
      if (!submitted && send && !send.disabled) {
        submitted = true;
        send.click();
      }
      if (document.body.innerText.includes('Confirmed Thread')) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Sent folder did not refresh after confirmation'));
      setTimeout(tick, 30);
    };
    tick();
  })`);
  await wait(300);
  assert.equal(sendRequests.length, 3);
  assert.ok(sendRequests[1].requestKey);
  assert.equal(sendRequests[2].requestKey, sendRequests[1].requestKey);
  assert.equal(sentReads() - beforeConfirmation, 1, 'Each confirmed send must refresh the active folder once');

  // 5. Virtualized rendering check with 1,000 items (DOM row count must stay bounded)
  await evaluate(`(() => {
    const link = [...document.querySelectorAll('a,button')].find((el) => el.textContent?.trim().startsWith('所有邮件'));
    if (!link) throw new Error('All mail nav missing');
    link.click();
  })()`);
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const tick = () => {
      if (document.body.innerText.includes('Bulk Thread 0')) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('1000-item list did not render'));
      setTimeout(tick, 30);
    };
    tick();
  })`);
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
} finally {
  ws?.close();
  chrome.kill('SIGKILL');
  vite.kill('SIGKILL');
  await rm(folder, { recursive: true, force: true, maxRetries: 3 });
}
process.exit(0);
