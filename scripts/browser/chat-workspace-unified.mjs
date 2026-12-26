import { startIsolatedChromium } from './isolated-chromium.mjs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const PORT = Number(process.env.CHAT_TEST_PORT ?? 4191);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const screenshotDir = process.env.CHAT_SCREENSHOT_DIR || '';

const vite = spawn(
  process.execPath,
  [fileURLToPath(new URL('../../node_modules/vite/bin/vite.js', import.meta.url)), '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'],
  {
    cwd: fileURLToPath(new URL('../../app/frontend/', import.meta.url)),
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


let browser;
audit: try {
  browser = await startIsolatedChromium({ prefix: 'getrich-chat-p2-' });
  const ws = browser.socket;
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

  const inboxPageRequests = [];
  const deepLinkRetryAudit = process.argv.includes('--deep-link-retry');
  let failNextPage = deepLinkRetryAudit;
  const stalePaginationAudit = process.argv.includes('--stale-pagination');
  let stalePageRejected = false;
  let changeToken = '1:0';
  let statusReads = 0;
  const chatReplyRequests = [];
  let chatReplyFail = true;
  let sessionEmail = 'admin@example.com';
  const messageHistoryRequests = [];
  const bulk1000 = Array.from({ length: 1000 }, (_, i) => ({
    id: `conv-${i}`,
    accountId: 'acc-ig-1',
    channel: 'instagram',
    name: `Customer ${i}`,
    preview: `Latest message preview ${i}`,
    updatedAt: new Date(1700000000000 - i * 60_000).toISOString(),
    archived: false,
    unread: i < 2,
  }));

  await call('Page.enable');
  await call('Network.enable');
  await call('Network.setBlockedURLs', { urls: ['https://*/*'] });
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
      return reply(200, { email: sessionEmail, isSuperAdmin: true });
    }
    if (path === '/api/account/integrations/lifecycle') {
      return reply(200, {
        providers: [
          { providerId: 'gmail', enabled: false, configured: false, health: 'disabled', connectedAccounts: 0 },
          { providerId: 'zernio', enabled: true, configured: true, health: 'healthy', connectedAccounts: 1 },
          { providerId: 'frankfurter', enabled: true, configured: true, health: 'healthy', connectedAccounts: 0 },
        ],
      });
    }
    if (path === '/api/account/chat/inbox/page') {
      const body = request.postData ? JSON.parse(request.postData) : {};
      inboxPageRequests.push(body);
      if (body.cursor === 'page-2' || body.cursor === 'page-2-fresh') {
        if (stalePaginationAudit && body.cursor === 'page-2') {
          stalePageRejected = true;
          return reply(409, { error: 'inbox_page_changed' });
        }
        if (failNextPage) return reply(503, { error: 'inbox_access_unavailable' });
        return reply(200, {
          accounts: [{ id: 'acc-ig-1', channel: 'instagram', label: '@studio.ig' }],
          conversations: [
            {
              id: 'conv-1000',
              accountId: 'acc-ig-1',
              channel: 'instagram',
              name: 'Customer 1000',
              preview: 'Page 2 conversation',
              updatedAt: new Date(1699000000000).toISOString(),
              archived: false,
              unread: false,
            },
          ],
          failedAccountIds: [],
          truncated: false,
          webhookChangeToken: changeToken,
        });
      }
      return reply(200, {
        accounts: [{ id: 'acc-ig-1', channel: 'instagram', label: '@studio.ig' }],
        conversations: bulk1000,
        failedAccountIds: [],
        truncated: true,
        webhookChangeToken: changeToken,
        nextCursor: stalePageRejected ? 'page-2-fresh' : 'page-2',
      });
    }
    if (path === '/api/account/chat/inbox/messages') {
      const body = request.postData ? JSON.parse(request.postData) : {};
      messageHistoryRequests.push(body);
      if (body.conversationId === 'conv-1') {
        const page = body.cursor === 'older' ? [0, 19] : changeToken === '1:0' ? [18, 138] : [19, 139];
        return reply(200, {
          messages: Array.from({ length: page[1] - page[0] }, (_, index) => {
            const id = page[0] + index;
            return {
              id: `long-${id}`,
              text: id === 18 && body.cursor ? 'old duplicate' : `History fixture ${id}`,
              sentAt: new Date(1700000000000 + id * 1_500).toISOString(),
              outgoing: id % 2 === 0,
            };
          }),
          nextCursor: body.cursor ? null : 'older',
        });
      }
      return reply(200, {
        messages: [
          {
            id: 'msg-1',
            text: `Hello from ${body.conversationId}`,
            sentAt: new Date(1700000000000).toISOString(),
            outgoing: false,
          },
        ],
        nextCursor: null,
      });
    }
    if (path === '/api/account/chat/inbox/reply') {
      const body = request.postData ? JSON.parse(request.postData) : {};
      chatReplyRequests.push(body);
      return chatReplyFail
        ? reply(502, { error: 'inbox_reply_unconfirmed' })
        : reply(200, { conversationId: body.conversationId, messageId: 'synthetic-reply' });
    }
    if (path === '/api/account/mail-translation/preferences') {
      return reply(200, { enabled: false, mode: 'manual', provider: 'google', targetLanguage: 'zh-CN', aiProviderId: null, aiModelId: null });
    }
    if (path === '/api/account/chat/inbox/webhook-status') {
      statusReads += 1;
      return reply(200, { configured: true, changeToken });
    }
    return reply(200, {});
  });

  if (process.argv.includes('--reply-attempt-storage')) {
    const conversation = 'acc-ig-1:conv-0';
    const content = 'Secret synthetic chat reply 中文';
    const keyPrefix = 'getrich:chat-reply-attempt:';
    const until = async (condition) => {
      for (let i = 0; i < 200; i++) {
        if (await evaluate(condition)) return;
        await wait(60);
      }
      const detail = await evaluate(`({url:location.href,body:document.body.innerText.slice(-1200),value:document.querySelector('[aria-label=输入回复]')?.value,disabled:document.querySelector('[aria-label=输入回复]')?.disabled,sendDisabled:document.querySelector('[aria-label=发送回复]')?.disabled})`);
      throw Error('Not observed: ' + condition + ' ' + JSON.stringify(detail));
    };
    const openReply = async () => {
      await until('!!document.querySelector("[aria-label=输入回复]")');
      await evaluate(`(() => {
        const input = document.querySelector('[aria-label=输入回复]');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, ${JSON.stringify(content)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await until('!document.querySelector("[aria-label=发送回复]")?.disabled');
      await evaluate('document.querySelector("[aria-label=发送回复]").click()');
    };
    await call('Page.navigate', { url: `${BASE_URL}/app/chat?conversation=${encodeURIComponent(conversation)}` });
    await openReply();
    await until("document.body.innerText.includes('原文重试会沿用同一发送编号')");
    assert.equal(chatReplyRequests.length, 1, 'Only one request after an uncertain send');
    const attempt = await evaluate(`Object.entries(sessionStorage).filter(([key]) => key.startsWith(${JSON.stringify(keyPrefix)}))`);
    assert.equal(attempt.length, 1);
    assert.ok(attempt[0][0].startsWith(keyPrefix + 'v2:'));
    assert.ok(!JSON.stringify(attempt).includes(content), 'Reply text never enters sessionStorage');
    assert.equal(JSON.parse(attempt[0][1])[0][1], chatReplyRequests[0].idempotencyKey);
    await call('Page.reload');
    await until('document.readyState === "complete" && !!document.querySelector("[aria-label=输入回复]") && document.querySelector("[aria-label=输入回复]").value === ""');
    await openReply();
    await until("document.body.innerText.includes('原文重试会沿用同一发送编号')");
    assert.equal(chatReplyRequests.length, 2);
    assert.equal(chatReplyRequests[0].idempotencyKey, chatReplyRequests[1].idempotencyKey);
    chatReplyFail = false;
    await until('!document.querySelector("[aria-label=发送回复]")?.disabled');
    await evaluate('document.querySelector("[aria-label=发送回复]").click()');
    await until("document.body.innerText.includes('已提交，送达状态以平台回执为准')");
    assert.equal(chatReplyRequests.length, 3);
    assert.equal(chatReplyRequests[0].idempotencyKey, chatReplyRequests[2].idempotencyKey);
    assert.equal(await evaluate(`Object.keys(sessionStorage).filter(key => key.startsWith(${JSON.stringify(keyPrefix)})).length`), 0);
    // A new unresolved reply followed by a different authenticated identity
    // must neither expose the prior marker nor reuse its idempotency key.
    chatReplyFail = true;
    await openReply();
    await until("document.body.innerText.includes('原文重试会沿用同一发送编号')");
    assert.equal(chatReplyRequests.length, 4);
    assert.notEqual(chatReplyRequests[3].idempotencyKey, chatReplyRequests[0].idempotencyKey,
      'A new reply after confirmed success gets a new key');
    sessionEmail = 'another@example.com';
    await call('Page.reload');
    await until('document.readyState === "complete" && !!document.querySelector("[aria-label=输入回复]") && document.querySelector("[aria-label=输入回复]").value === ""');
    await until(`import('/src/lib/query-client.ts').then(m => m.getActiveCacheScopeKey().includes('another@example.com'))`);
    await until("document.body.innerText.includes('Hello from conv-0')");
    assert.equal(await evaluate(`Object.keys(sessionStorage).filter(key => key.startsWith(${JSON.stringify(keyPrefix)})).length`), 0, 'Different authenticated scope removes retired transient reply metadata');
    chatReplyFail = false;
    await openReply();
    await until("document.body.innerText.includes('已提交，送达状态以平台回执为准')");
    assert.equal(chatReplyRequests.length, 5);
    assert.notEqual(chatReplyRequests[4].idempotencyKey, chatReplyRequests[3].idempotencyKey,
      'Same provider account/conversation identifiers under a different owner cannot reuse the prior key');
    console.log('Chat uncertain reply: same scoped UUID across real reload; no plaintext; definitive success removes attempt; changed user retires old marker and key.');
    break audit;
  }
  if (deepLinkRetryAudit) {
    const linkedId = 'acc-ig-1:conv-1000';
    await call('Page.navigate', { url: `${BASE_URL}/app/chat?conversation=${encodeURIComponent(linkedId)}` });
    const until = async (condition) => {
      for (let i = 0; i < 150; i++) {
        if (await evaluate(condition)) return;
        await wait(60);
      }
      throw Error('Not observed: ' + condition);
    };
    const tailReads = () => inboxPageRequests.filter(({ cursor }) => cursor === 'page-2').length;
    await until("document.body.innerText.includes('会话链接暂时无法打开') || document.body.innerText.includes('加载下一页失败')");
    await wait(1800);
    assert.equal(tailReads(), 1, 'Do not autonomously repeat the same failed cursor');
    assert.equal(await evaluate("new URL(location.href).searchParams.get('conversation')"), linkedId);
    assert.equal(messageHistoryRequests.length, 0);
    await evaluate("document.querySelector('[aria-label=刷新会话]').click()");
    await wait(1500);
    assert.ok(inboxPageRequests.filter(({ cursor }) => !cursor).length > 1, 'Refresh checked the inbox head');
    assert.equal(tailReads(), 1, 'Refreshing the inbox head does not retry a failed linked page');
    failNextPage = false;
    await evaluate("[...document.querySelectorAll('button')].find((button) => button.textContent.trim() === '重试').click()");
    await until("document.body.innerText.includes('Hello from conv-1000')");
    assert.equal(tailReads(), 2, 'One explicit retry loads the failed cursor and opens the linked conversation');
    assert.equal(await evaluate("new URL(location.href).searchParams.get('conversation')"), linkedId);
    assert.equal(messageHistoryRequests[0]?.conversationId, 'conv-1000');
    console.log('Chat deep link: single failed page request, preserved URL, explicit retry opens target.');
    break audit;
  }
  await call('Page.navigate', { url: `${BASE_URL}/app/chat` });
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 15000;
    const tick = () => {
      if (document.body?.innerText.includes('Customer 0')) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Chat list did not load: ' + document.body.innerText.slice(0, 300)));
      setTimeout(tick, 50);
    };
    tick();
  })`);

  if (process.argv.includes('--filtered-pagination') || stalePaginationAudit) {
    await evaluate(`(() => {
      const search = document.querySelector('input[type="search"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'Customer 1000');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 10000;
      const tick = () => {
        const button = [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === '加载更多');
        if (button && !document.querySelector('[data-chat-row-key]')) {
          button.click();
          return resolve(true);
        }
        if (Date.now() > deadline) return reject(new Error('No load-more control for an empty filtered page'));
        setTimeout(tick, 30);
      };
      tick();
    })`);
    if (stalePaginationAudit) {
      await evaluate(`new Promise((resolve, reject) => {
        const deadline = Date.now() + 10000;
        const tick = () => {
          const button = [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === '刷新列表');
          if (button && document.body.innerText.includes('分页期间会话列表已变化')) {
            button.click();
            return resolve(true);
          }
          if (Date.now() > deadline) return reject(new Error('Stale cursor did not offer a refresh'));
          setTimeout(tick, 30);
        };
        tick();
      })`);
      await evaluate(`new Promise((resolve, reject) => {
        const deadline = Date.now() + 10000;
        const tick = () => {
          const button = [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === '加载更多');
          if (button && !button.disabled) { button.click(); return resolve(true); }
          if (Date.now() > deadline) return reject(new Error('Fresh cursor not available'));
          setTimeout(tick, 30);
        };
        tick();
      })`);
    }
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 10000;
      const tick = () => {
        if (document.querySelector('[data-chat-row-key="acc-ig-1:conv-1000"]')) return resolve(true);
        if (Date.now() > deadline) return reject(new Error('Filtered match on the next page is unreachable'));
        setTimeout(tick, 30);
      };
      tick();
    })`);
    assert.equal(inboxPageRequests.filter(({ cursor }) => cursor === 'page-2').length, 1);
    if (stalePaginationAudit) assert.equal(inboxPageRequests.filter(({ cursor }) => cursor === 'page-2-fresh').length, 1);
    console.log(stalePaginationAudit ? 'Chat stale pagination: explicitly refreshed and fetched the new cursor.' : 'Chat filtered pagination: no match on first page, load more reaches the older match.');
    break audit;
  }
  if (process.argv.includes('--composer-layout')) {
    await evaluate("document.querySelector('[data-chat-row-key=\"acc-ig-1:conv-0\"]').click()");
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 10000;
      const tick = () => {
        if (document.querySelector('.cx-composer-plain textarea')) return resolve(true);
        if (Date.now() > deadline) return reject(new Error('Plain composer missing'));
        setTimeout(tick, 30);
      };
      tick();
    })`);
    for (const width of [1440, 1024, 390]) {
      for (const dark of [false, true]) {
        await call('Emulation.setDeviceMetricsOverride', {width,height:844,deviceScaleFactor:1,mobile:false});
        await evaluate(`document.documentElement.classList.toggle('dark', ${dark})`);
        await wait(150);
        const geometry = await evaluate(`(() => {
          const box = document.querySelector('.cx-composer-plain');
          const input = box.querySelector('textarea');
          const send = box.querySelector('button[type=submit]');
          const rect = box.getBoundingClientRect(), field = input.getBoundingClientRect(), button = send.getBoundingClientRect();
          const style = getComputedStyle(input);
          return {height:rect.height,border:style.borderTopWidth,resize:style.resize,
            fieldHeight:field.height,bottomGap:rect.bottom-button.bottom,rightGap:rect.right-button.right,
            buttonHeight:button.height,overlap:field.bottom-button.top,overflow:document.documentElement.scrollWidth>innerWidth,
            disabled:send.disabled};
        })()`);
        assert.equal(geometry.border,'0px');
        assert.equal(geometry.resize,'none');
        assert.ok(geometry.fieldHeight >= 40 && geometry.height <= 128, JSON.stringify(geometry));
        assert.ok(geometry.bottomGap >= 7 && geometry.bottomGap <= 14, JSON.stringify(geometry));
        assert.ok(geometry.rightGap >= 7 && geometry.rightGap <= 14, JSON.stringify(geometry));
        assert.ok(geometry.overlap <= 1 && !geometry.overflow && geometry.disabled, JSON.stringify(geometry));
        console.log(JSON.stringify({width,dark,...geometry}));
      }
    }
    await evaluate(`(() => {
      const ta = document.querySelector('.cx-composer-plain textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(ta, 'Draft fixture');
      ta.dispatchEvent(new Event('input',{bubbles:true}));
    })()`);
    await wait(50);
    assert.equal(await evaluate("document.querySelector('.cx-composer-plain button[type=submit]').disabled"),false);
    assert.equal(chatReplyRequests.length,0);
    break audit;
  }
  if (process.argv.includes('--time-format-projection')) {
    const counts = await evaluate(`(async () => {
      const { chatTime } = await import('/src/lib/chat-time.ts');
      const { getDateTimePreferences, setDateTimePreferences } = await import('/src/lib/datetime/clock.ts');
      const original = Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, 'format');
      const oldPrefs = getDateTimePreferences();
      let reads = 0;
      Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', {
        ...original,
        get() { reads++; return original.get.call(this); }
      });
      try {
        // Equivalent to the old eager mapper: every loaded conversation.
        const timestamps = ${JSON.stringify(bulk1000.map(({ updatedAt }) => updatedAt))};
        for (const timestamp of timestamps) chatTime({ sentAt: timestamp });
        const eagerReads = reads;
        reads = 0;
        const mounted = document.querySelectorAll('[data-chat-row-key]').length;
        const timeZone = oldPrefs.timeZone === 'America/Los_Angeles' ? 'UTC' : 'America/Los_Angeles';
        setDateTimePreferences({ timeZone });
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const actualReads = reads;
        const mountedAfter = document.querySelectorAll('[data-chat-row-key]').length;
        const firstLabel = document.querySelector('.cx-row-time')?.textContent;
        return { eagerReads, actualReads, mounted, mountedAfter, firstLabel };
      } finally {
        Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', original);
        setDateTimePreferences(oldPrefs);
      }
    })()`);
    assert.equal(counts.mounted, counts.mountedAfter, 'Changing display preferences must preserve visible row count');
    assert.ok(counts.firstLabel, 'Live row still shows a date');
    assert.ok(counts.actualReads < counts.eagerReads / 4, 'Do not eagerly format 1,000 rows on preference changes');
    console.log(JSON.stringify(counts));
    break audit;
  }

  // 1. Default view must NOT open any conversation and must NOT fetch message history!
  const hasBackOnDefault = await evaluate(`Boolean(document.querySelector('[data-chat-back]'))`);
  assert.equal(hasBackOnDefault, false, 'Default Chat entry must show list, not open a conversation');
  assert.equal(messageHistoryRequests.length, 0, 'Default Chat entry must not fetch conversation history');
  assert.ok(await evaluate(`(async () => {
    const list = document.querySelector('.cx-list-scroll');
    const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (getComputedStyle(list).maskImage !== 'none') return false;
    list.scrollTop = 40;
    await nextFrame();
    const mask = getComputedStyle(list).maskImage;
    if (list.scrollTop <= 0 || !mask.includes('linear-gradient') || !mask.includes('rgba(0, 0, 0, 0)')) return false;
    list.scrollTop = 0;
    await nextFrame();
    return getComputedStyle(list).maskImage === 'none';
  })()`), 'Chat should share the top content fade only after scrolling');


  // 2. 1,000 conversations must be virtualized (bounded DOM rows)
  const domRowCount1000 = await evaluate(`document.querySelectorAll('[data-index]').length`);
  assert.ok(domRowCount1000 > 0 && domRowCount1000 < 100, 'Expected bounded DOM rows for 1,000 chats, got ' + domRowCount1000);

  // 3. Conversation heading must match the first mail date group geometry.
  const listLayout = `(() => {
    const sidebar = document.querySelector('.workspace-split-sidebar');
    const pane = document.querySelector('.cx-detail').getBoundingClientRect();
    const heading = document.querySelector('[data-slot="workspace-list-header"]').getBoundingClientRect();
    const row = document.querySelector('.cx-row').getBoundingClientRect();
    const refresh = document.querySelector('[aria-label="刷新会话"]').getBoundingClientRect();
    return {
      sidebarWidth: sidebar ? Math.round(sidebar.getBoundingClientRect().width) : 0,
      headingInset: Math.round(heading.top - pane.top),
      headingHeight: Math.round(heading.height),
      rowGap: Math.round(row.top - heading.bottom),
      firstRowStart: Math.round(row.top - pane.top),
      refreshHeight: Math.round(refresh.height),
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
    };
  })()`;
  const assertListGeometry = ({ sidebarWidth, ...metrics }, headingInset) => {
    assert.ok(sidebarWidth >= 240 && sidebarWidth <= 420 || headingInset === 8, 'Sidebar width out of bounds: ' + sidebarWidth);
    assert.deepEqual(metrics, {
      headingInset,
      headingHeight: 24,
      rowGap: 8,
      firstRowStart: headingInset + 24 + 8,
      refreshHeight: 24,
      overflowX: false,
    });
  };
  const layoutMetrics = await evaluate(listLayout);
  assertListGeometry(layoutMetrics, 14);

  if (screenshotDir) {
    const shot = await call('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(screenshotDir, 'chat-list-desktop.png'), Buffer.from(shot.data, 'base64'));
  }

  // 4. Filter by search, click Customer 0 -> verify history loads -> type draft -> Esc returns -> search preserved!
  await evaluate(`(() => {
    const search = document.querySelector('input[type="search"]');
    if (!search) throw new Error('Search input missing');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(search, 'Customer 0');
    search.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await wait(80);
  await evaluate(`(() => {
    const row = document.querySelector('[data-chat-row-key="acc-ig-1:conv-0"]');
    if (!row) throw new Error('Customer 0 row missing');
    row.click();
  })()`);
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 8000;
    const tick = () => {
      if (document.body.innerText.includes('Hello from conv-0') && document.querySelector('[data-chat-back]')) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Chat thread did not open'));
      setTimeout(tick, 50);
    };
    tick();
  })`);
  assert.equal(messageHistoryRequests.length, 1, 'Opening conversation must fetch its history once');

  if (screenshotDir) {
    const shot = await call('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(screenshotDir, 'chat-detail-desktop.png'), Buffer.from(shot.data, 'base64'));
  }

  // Type draft, then click Back and verify search preserved + draft preserved on re-open
  await evaluate(`(() => {
    const ta = document.querySelector('textarea');
    if (!ta) throw new Error('Reply textarea missing');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, 'Draft preserved test');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await wait(50);
  await evaluate(`document.querySelector('[data-chat-back]')?.click()`);
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const tick = () => {
      if (!document.querySelector('[data-chat-back]') && document.querySelector('[data-chat-row-key="acc-ig-1:conv-0"]')) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Did not return to list'));
      setTimeout(tick, 30);
    };
    tick();
  })`);
  const preservedSearch = await evaluate(`document.querySelector('input[type="search"]')?.value`);
  assert.equal(preservedSearch, 'Customer 0', 'Search query must be preserved after returning from detail');

  // Re-open via browser forward or click and verify draft preserved
  await evaluate(`document.querySelector('[data-chat-row-key="acc-ig-1:conv-0"]')?.click()`);
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const tick = () => {
      const ta = document.querySelector('textarea');
      if (ta && ta.value === 'Draft preserved test') return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Draft was lost across list/detail switch'));
      setTimeout(tick, 30);
    };
    tick();
  })`);

  // Test browser Back button
  await evaluate(`window.history.back()`);
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const tick = () => {
      if (!document.querySelector('[data-chat-back]')) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Browser back did not return to list'));
      setTimeout(tick, 30);
    };
    tick();
  })`);

  assert.equal(messageHistoryRequests.length, 1, 'Warm reopen must not read the head again');
  const setSearch = (value) => evaluate(`(() => {
    const input = document.querySelector('input[type="search"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const waitFor = (expression) => evaluate(`new Promise((resolve, reject) => {
    const deadline = performance.now() + 5000;
    const tick = () => {
      if ((${expression})) return resolve(true);
      if (performance.now() > deadline) return reject(new Error("Chat expectation timed out: " + JSON.stringify({rows:[...document.querySelectorAll("[data-chat-history-key]")].map(x=>x.dataset.chatHistoryKey), body:document.querySelector(".cx-thread")?.innerText.slice(0,200), scroll:document.querySelector(".cx-thread-viewport")?.scrollTop})));
      requestAnimationFrame(tick);
    };
    tick();
  })`);
  await setSearch('Customer 1');
  await waitFor("document.querySelector('[data-chat-row-key=\"acc-ig-1:conv-1\"]')");
  await evaluate(`document.querySelector('[data-chat-row-key="acc-ig-1:conv-1"]').click()`);
  await waitFor(`(() => {
    const latest = document.querySelector('[data-chat-history-key="long-137"]');
    return latest && latest.getBoundingClientRect().top < document.querySelector('.cx-thread-viewport').getBoundingClientRect().bottom;
  })()`);
  const composerResult = await evaluate(`(() => {
    const textarea = document.querySelector('textarea');
    const latest = document.querySelector('[data-chat-history-key="long-137"]');
    const viewport = document.querySelector('.cx-thread-viewport');
    const initialScroll = viewport.scrollTop;
    textarea.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(textarea, 'Typing');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    return new Promise((resolve) => requestAnimationFrame(() => resolve({
      retained: latest === document.querySelector('[data-chat-history-key="long-137"]'),
      focus: document.activeElement === textarea,
      distance: Math.abs(initialScroll - viewport.scrollTop),
      mounted: document.querySelectorAll('[data-chat-history-key]').length,
    })));
  })()`);
  assert.ok(composerResult.mounted > 0 && composerResult.mounted < 35, 'History DOM must be bounded');
  assert.ok(composerResult.retained && composerResult.focus && composerResult.distance <= 1, 'Typing must preserve focus, scroll and rendered history identity');
  await evaluate(`document.querySelector('.cx-thread-viewport').scrollTop = 0`);
  await waitFor(`document.querySelector('[data-chat-history-key="long-18"]')`);
  const oldAnchorTop = await evaluate(`document.querySelector('[data-chat-history-key="long-18"]').getBoundingClientRect().top`);
  await evaluate(`[...document.querySelectorAll('.cx-thread button')].find(button => button.textContent.includes('加载更早消息')).click()`);
  await waitFor(`!document.querySelector('[data-chat-history-controls] button')`);
  const anchor = await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
    const matches = document.querySelectorAll('[data-chat-history-key="long-18"]');
    resolve({ count: matches.length, top: matches[0]?.getBoundingClientRect().top,
      authoritative: matches[0]?.textContent.includes('History fixture 18') });
  })))`);
  assert.equal(anchor.count, 1, 'Prepend must keep its previous viewport anchor and deduplicate IDs');
  assert.ok(anchor.authoritative, 'A duplicate on an older page must not overwrite the current head record');
  assert.ok(Math.abs(anchor.top - oldAnchorTop) <= 8, 'Prepend must not jump: '+JSON.stringify({oldAnchorTop,anchor}));
  const beforeWarm = messageHistoryRequests.length;
  await evaluate(`document.querySelector('[data-chat-back]').click()`);
  await setSearch('Customer 0');
  await waitFor("document.querySelector('[data-chat-row-key=\"acc-ig-1:conv-0\"]')");
  await evaluate(`document.querySelector('[data-chat-row-key="acc-ig-1:conv-0"]').click()`);
  await waitFor("document.body.innerText.includes('Hello from conv-0')");
  assert.equal(messageHistoryRequests.length, beforeWarm, 'A/B/A must use scoped history without a second read');
  await evaluate(`document.querySelector('[data-chat-back]').click()`);

  // Keep navigating within one inbox across the eight-second polling interval.
  const beforeStatus = statusReads;
  const beforePages = inboxPageRequests.length;
  changeToken = '2:0';
  bulk1000[0].preview = 'New webhook preview';
  for (let i = 0; i < 3; i++) {
    await waitFor(`!!document.querySelector('[data-chat-row-key="acc-ig-1:conv-0"]')`);
    await evaluate(`document.querySelector('[data-chat-row-key="acc-ig-1:conv-0"]').click()`);
    await waitFor(`!!document.querySelector('[data-chat-back]')`);
    await wait(1700);
    await evaluate(`document.querySelector('[data-chat-back]').click()`);
    await wait(1700);
  }
  assert.ok(statusReads > beforeStatus, 'Opening conversations must not postpone webhook polling');
  assert.equal(inboxPageRequests.length, beforePages + 1, 'A changed token should refresh the inbox once');
  assert.ok(await evaluate(`document.body.innerText.includes('New webhook preview')`));

  // Inactive cached conversations are stale after a webhook, not dropped.
  const beforeWebhookReopen = messageHistoryRequests.length;
  await setSearch('Customer 1');
  await waitFor("document.querySelector('[data-chat-row-key=\"acc-ig-1:conv-1\"]')");
  await evaluate(`document.querySelector('[data-chat-row-key="acc-ig-1:conv-1"]').click()`);
  await waitFor(`document.querySelector('[data-chat-history-key="long-138"]')`);
  assert.equal(messageHistoryRequests.length, beforeWebhookReopen + 1, 'Webhook invalidation must revalidate inactive history once on reopen');
  assert.equal(messageHistoryRequests.at(-1)?.cursor, undefined, 'Revalidation must not restart the older-page chain');
  await evaluate(`document.querySelector('.cx-thread-viewport').scrollTop = 0`);
  await waitFor(`document.querySelector('[data-chat-history-key="long-0"]')`);
  assert.ok(!(await evaluate(`Boolean(document.querySelector('[data-chat-history-controls] button'))`)), 'Revalidation must preserve the exhausted older cursor');
  await evaluate(`document.querySelector('[data-chat-back]').click()`);

  // Test mobile viewport (390x844) & dark theme no overflow
  await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await evaluate(`document.documentElement.classList.add('dark')`);
  await wait(100);
  const mobileOverflow = await evaluate(`document.documentElement.scrollWidth > window.innerWidth`);
  assert.equal(mobileOverflow, false, 'Mobile dark chat list must not overflow horizontally');
  const mobileLayoutMetrics = await evaluate(listLayout);
  assertListGeometry(mobileLayoutMetrics, 8);

  console.log(JSON.stringify({
    ok: true,
    domRowCount1000,
    sidebarWidth: layoutMetrics.sidebarWidth,
    listLayout: { desktop: layoutMetrics, mobile: mobileLayoutMetrics },
    inboxPageRequests: inboxPageRequests.length,
    messageHistoryRequests: messageHistoryRequests.length,
    mobileOverflow,
  }));
} finally {
  try { await browser?.close(); } finally { vite?.kill('SIGKILL'); }
}
process.exit(0);
