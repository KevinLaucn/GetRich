import assert from 'node:assert/strict';
import { startIsolatedChromium } from './isolated-chromium.mjs';
import { isNavigationContextError, navigateDocument } from './document-ready.mjs';
import { setTimeout as wait } from 'node:timers/promises';

const suppliedUrl = process.env.GETRICH_PREVIEW_URL;
assert.ok(suppliedUrl, 'Specify an isolated account-API Vite preview with GETRICH_PREVIEW_URL');
const { origin, hostname, port } = new URL(suppliedUrl);
assert.ok(['127.0.0.1', 'localhost'].includes(hostname) && port && port !== '4178');
let browser;
try {
  browser = await startIsolatedChromium({ prefix: 'getrich-task-search-' });
  const { socket } = browser;
  let nextId = 0;
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timeout = AbortSignal.timeout(6000);
    timeout.addEventListener('abort', () => reject(timeout.reason), { once: true });
    const onMessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.id !== id) return;
      socket.removeEventListener('message', onMessage);
      if (message.error) reject(Error(message.error.message));
      else resolve(message.result);
    };
    socket.addEventListener('message', onMessage, { signal: timeout });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description ?? expression);
    return result.result.value;
  };
  async function until(expression) {
    for (let i = 0; i < 100; i++) {
      try {
        if (await evaluate(expression)) return;
      } catch (error) {
        if (!isNavigationContextError(error)) throw error;
      }
      await wait(35);
    }
    assert.fail('not observed: ' + expression + ' / ' +
      JSON.stringify(await evaluate('({ requests: window.fixtureTaskRequests, page: document.body?.innerText.slice(-1000) })')));
  }

  await call('Page.enable');
  await call('Network.enable');
  await call('Network.setBlockedURLs', { urls: [origin + '/api/*', 'https://*/*'] });
  await call('Page.addScriptToEvaluateOnNewDocument', { source: `{
    const rollover = new URL(location.href).searchParams.has('rollover');
    const email = rollover ? 'tasks-rollover@example.test' : 'tasks-search@example.test';
    if (rollover) {
      window.fixtureTaskTime = Date.parse('2026-12-31T23:59:40Z');
      Date.now = () => window.fixtureTaskTime;
    }
    const summaryDays = window.fixtureSummaryDays = [];
    const day = () => new Date(Date.now()).toISOString().slice(0, 10);
    localStorage.setItem('fcj-account-profile:' + email, JSON.stringify({ dataSource: 'live' }));
    const realFetch = window.fetch;
    const calls = window.fixtureTaskRequests = [];
    const releases = new Map();
    window.releaseTaskQuery = (search) => releases.get(search)?.forEach(fn => fn());
    const now = '2026-12-23T00:00:00Z';
    const statuses = ['not_started', 'in_progress', 'waiting', 'completed', 'cancelled'];
    function tasks(search, status) {
      const id = '11111111-1111-4111-8111-11111111111' + (statuses.indexOf(status)+1);
      const title = 'Fixture ' + (search || 'initial') + ' ' + status;
      return Response.json({ items: [{
        id, title, status, completedAt: status === 'completed' ? now : null,
        workspaceId: '22222222-2222-4222-8222-222222222222', createdBy: email, assignee: email,
        actionType: 'internal', originType: 'manual', priority: 'normal',
        dueHasTime: false, version: 1, links: [], createdAt: now, updatedAt: now,
      }], hasMore: true, nextCursor: 'next-fixture-page' });
    }
    window.fetch = (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return realFetch(input, init);
      if (url.pathname === '/api/account/session') return Promise.resolve(Response.json({ email, isSuperAdmin: true }));
      if (url.pathname === '/api/account/tasks/summary') {
        summaryDays.push(day());
        return Promise.resolve(Response.json({
        homeTasks: [], total: 4, openCount: 4, dueTodayCount: 0, overdueCount: 0,
          notStartedCount: 1, inProgressCount: 1, waitingCount: 1, completedCount: 1, cancelledCount: 0,
        }));
      }
      if (url.pathname === '/api/account/tasks' && request.method === 'GET') {
        const search = url.searchParams.get('search') ?? '';
        const view = url.searchParams.get('status') ?? 'list';
        const status = statuses.includes(view) ? view : 'not_started';
        const entry = { search, view, aborted: false, dueToday: url.searchParams.get('dueToday') === 'true', day: day() };
        calls.push(entry);
        if (!search) return Promise.resolve(tasks(search, status));
        return new Promise((resolve, reject) => {
          const abort = () => { entry.aborted = true; reject(request.signal.reason); };
          request.signal.addEventListener('abort', abort, { once: true });
          if (request.signal.aborted) return abort();
          const finish = () => {
            request.signal.removeEventListener('abort', abort);
            if (!request.signal.aborted) resolve(tasks(search, status));
          };
          const pending = releases.get(search) ?? [];
          pending.push(finish);
          releases.set(search, pending);
        });
      }
      return Promise.resolve(Response.json({ error: 'fixture_unavailable' }, { status: 404 }));
    };
  }` });
  const query = 'document.querySelector(\'input[aria-label="搜索任务"]\')';
  const known = (text) => 'Boolean(document.body?.innerText.includes(' + JSON.stringify(text) + '))';
  const type = (value) => evaluate(`(() => {
    const x = ${query};
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(x, ${JSON.stringify(value)});
    x.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  const click = (text) => evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(text)}).click()`);
  const requests = () => evaluate('fixtureTaskRequests.filter(call => call.search)');
  const count = (search) => `fixtureTaskRequests.filter(call => call.search === ${JSON.stringify(search)}).length`;
  const release = (search) => evaluate('releaseTaskQuery(' + JSON.stringify(search) + ')');

  await navigateDocument(call, evaluate, origin + '/app/tasks');
  await until(known('Fixture initial not_started'));
  const counts = () => evaluate(`(() => {
    const nav = document.querySelector('nav[aria-label="任务分类"]');
    return [...nav.querySelectorAll('button')].map(row => {
      const badge = row.querySelector('.workspace-nav-count');
      if (!badge) return null;
      const css = getComputedStyle(badge);
      return { variant: badge.dataset.badgeVariant, border: css.borderTopColor, width: css.borderTopWidth,
        background: css.backgroundColor, weight: css.fontWeight, active: row.getAttribute('aria-current') === 'page' };
    });
  })()`);
  for (const dark of [false, true]) {
    await evaluate(`document.documentElement.classList.toggle('dark', ${dark})`);
    const badges = await counts();
    assert.equal(badges.length, 2);
    assert.ok(badges.every(b => b?.variant === 'outline' && b.width === '1px' && b.weight === '400'));
    assert.notEqual(badges.find(b => b.active).border, badges.find(b => !b.active).border);
    assert.ok(await evaluate(`[...document.querySelectorAll('nav[aria-label="任务工作区待办筛选"] button')].every(row => row.querySelector('.workspace-nav-count')?.dataset.badgeVariant === 'outline')`));
  }
  await evaluate("document.documentElement.classList.remove('dark')");
  await click('看板');
  await until(known('Fixture initial in_progress'));
  for (const word of ['f', 'fo', 'foo', 'food']) {
    await type(word);
    assert.equal(await evaluate(query + '.value'), word);
    await wait(55);
  }
  await until(count('food') + ' === 4');
  assert.deepEqual((await requests()).map(x => x.search), Array(4).fill('food'));
  assert.ok(await evaluate(known('Fixture initial in_progress')), 'same-scope rows stay visible until fresh results');
  assert.equal(await evaluate(`[...document.querySelectorAll('button')].some(x => x.textContent.trim() === '加载更多')`), false,
    'previous search cursors are not offered while the new search is pending');
  await release('food');
  await until(known('Fixture food in_progress'));

  await evaluate(`(() => {
    const input = ${query};
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  })()`);
  await call('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 });
  await wait(385);
  await call('Input.imeSetComposition', { text: 'nih', selectionStart: 3, selectionEnd: 3 });
  await wait(385);
  assert.equal((await requests()).length, 4, 'Chrome IME preedit must not issue a remote search');
  await call('Input.insertText', { text: '你好' });
  await until(count('food你好') + ' === 4');
  assert.ok(await evaluate(known('Fixture food in_progress')));
  await type('new term');
  await until(count('new term') + ' === 4');
  await until(`fixtureTaskRequests.filter(call => call.search === "food你好" && call.aborted).length === 4`);
  await release('new term');
  await until(known('Fixture new term in_progress'));
  await release('food你好');
  assert.equal(await evaluate(known('Fixture food你好 in_progress')), false, 'late text cannot replace current results');

  await click('列表');
  await until(`fixtureTaskRequests.some(call => call.search === "new term" && call.view === "list")`);
  assert.equal(await evaluate(known('Fixture new term in_progress')), false, 'board rows must not be used as list placeholders');
  await release('new term');
  await until(known('Fixture new term not_started'));

  const beforeFilter = await evaluate('fixtureTaskRequests.length');
  await evaluate(`[...document.querySelectorAll('.workspace-nav-label')].find(x => x.textContent === '进行中').closest('button').click()`);
  await until(`fixtureTaskRequests.slice(${beforeFilter}).some(call => call.search === "new term" && call.view === "in_progress")`);
  assert.equal(await evaluate(known('Fixture new term not_started')), false, 'a new status filter must never reuse mismatched rows');
  await release('new term');
  await until(known('Fixture new term in_progress'));
  await call('Emulation.setTimezoneOverride', { timezoneId: 'UTC' });
  await navigateDocument(call, evaluate, origin + '/app/tasks?rollover');
  await until(known('Fixture initial not_started'));
  const today = "document.querySelector('nav button[data-workspace-row=due_today]')";
  await until(`!!${today}`);
  await evaluate(`${today}.click()`);
  const dueOn = (day) => `fixtureTaskRequests.some(call => call.dueToday && call.view === 'list' && call.day === '${day}')`;
  await until(dueOn('2026-12-31'));
  await until("fixtureSummaryDays.includes('2026-12-31')");
  // Advance just 30 seconds, shorter than the cache's stale time. A foreground
  // notification alone cannot refetch a still-fresh previous day's query.
  await evaluate("window.fixtureTaskTime=Date.parse('2027-01-01T00:00:10Z');document.dispatchEvent(new Event('visibilitychange'))");
  await until(dueOn('2027-01-01'));
  await until("fixtureSummaryDays.includes('2027-01-01')");
  assert.equal(await evaluate(`${today}.getAttribute('aria-current')`), 'page');
  console.log('Tasks search: four characters → four board GETs, zero IME preedit GETs, four old GETs aborted, scoped rows kept and isolated by view/filter.');
} finally {
  await browser?.close();
}
