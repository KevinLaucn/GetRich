import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { startIsolatedChromium } from './isolated-chromium.mjs';
import { isNavigationContextError, navigateDocument } from './document-ready.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const temp = await mkdtemp(join(tmpdir(), 'getrich-desktop-tasks-'));
const frontend = fileURLToPath(new URL('../../app/frontend/', import.meta.url));
// Match the Windows frontend build, which does not set the web account API flag.
process.env.FACAI_ACCOUNT_API_BUILD = '0';
delete process.env.FACAI_RUNTIME;
const vite = await createServer({
  root: frontend,
  configFile: join(frontend, 'vite.config.js'),
  cacheDir: join(temp, 'vite-cache'),
  server: { host: '127.0.0.1', port: 0, hmr: false },
});
let browser;
try {
  await vite.listen();
  const origin = 'http://127.0.0.1:' + vite.httpServer.address().port;
  browser = await startIsolatedChromium({ prefix: 'getrich-desktop-tasks-browser-' });
  const { socket: ws } = browser;
  let sequence = 0;
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      const signal = AbortSignal.timeout(6000);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      ws.addEventListener(
        'message',
        function read({ data }) {
          const message = JSON.parse(data);
          if (message.id !== id) return;
          ws.removeEventListener('message', read);
          if (message.error) reject(new Error(message.error.message));
          else resolve(message.result);
        },
        { signal },
      );
      ws.send(JSON.stringify({ id, method, params }));
    });
  async function evaluate(expression) {
    const result = await call('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails)
      throw Error(result.exceptionDetails.exception?.description ?? expression);
    return result.result.value;
  }
  async function check(expression) {
    for (let i = 0; i < 130; i++) {
      try {
        if (await evaluate(expression)) return;
      } catch (error) {
        if (!isNavigationContextError(error)) throw error;
      }
      await wait(75);
    }
    throw Error(
      'Not observed: ' +
        expression +
        '\n' +
        JSON.stringify(
          await evaluate(
            '({ url: location.href, text: document.body?.innerText.slice(-1000), calls: window.taskFixtureCalls })',
          ),
        ),
    );
  }
  await call('Page.enable');
  await call('Runtime.enable');
  ws.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === 'Runtime.exceptionThrown')
      console.error(message.params.exceptionDetails.exception?.description);
  });
  await call('Network.enable');
  await call('Network.setBlockedURLs', { urls: [origin + '/api/*', 'https://*/*'] });
  await call('Page.addScriptToEvaluateOnNewDocument', {
    source: `{
      const server = 'https://tasks.example.test';
      const email = 'owner@example.test';
      const options = new URL(location.href).searchParams;
      const mode = options.get('mode') || 'live';
      const fail = options.has('fail');
      if (options.has('midnight')) {
        window.taskFixtureTime = Date.parse('2026-12-30T23:58:00Z');
        Date.now = () => window.taskFixtureTime;
      }
      localStorage.setItem('fcj-account-profile:' + email, JSON.stringify({ dataSource: mode }));
      const calls = window.taskFixtureCalls = [];
      const fixture = {
        id: '11111111-1111-4111-8111-111111111111', workspaceId: '22222222-2222-4222-8222-222222222222',
        createdBy: email, title: 'Remote task fixture', actionType: 'internal', originType: 'manual',
        status: 'not_started', priority: 'normal', dueHasTime: false, version: 1, links: [],
        createdAt: '2026-12-18T09:00:00Z', updatedAt: '2026-12-18T09:00:00Z',
      };
      const summary = {
        cancelledCount: 0, completedCount: 0, dueTodayCount: 0, homeTasks: [], inProgressCount: 0,
        notStartedCount: 1, openCount: 1, overdueCount: 0, total: 1, waitingCount: 0,
      };
      const response = (status, body) => ({ status, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
      window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
        if (command === 'desktop_bootstrap_state') return { activeServer: server, activeAccount: [server, email] };
        if (command === 'desktop_restore_session') return true;
        if (command !== 'desktop_http_request') return null;
        if (args.serverUrl !== server) throw Error('Unexpected desktop target');
        const { method, path, body } = args.request;
        if (path === '/api/account/session') return response(200, { email, isSuperAdmin: true });
        if (path.startsWith('/api/account/tasks')) {
          calls.push({ method, path, body });
          if (fail || method !== 'GET') return response(503, { error: 'task_store_unavailable' });
          if (path.startsWith('/api/account/tasks/summary')) return response(200, summary);
          return response(200, { items: [fixture], hasMore: false });
        }
        return response(404, { error: 'not_available' });
      } };
    }`,
  });

  const includes = (text) => 'Boolean(document.body?.innerText.includes(' + JSON.stringify(text) + '))';
  const callLog = () => evaluate('window.taskFixtureCalls');
  const navigate = (search) => navigateDocument(call, evaluate, origin + '/app/tasks?' + search);
  const button = (label) =>
    `[...document.querySelectorAll('button')].find((button) => button.textContent.trim() === ${JSON.stringify(label)})`;

  await navigate('mode=live');
  await check(includes('Remote task fixture'));
  assert.equal(await evaluate(includes('核对 PO-2026-0418')), false);
  assert.ok(
    (await callLog()).some(
      (call) => call.method === 'GET' && /\/tasks\?[^#]*tzOffsetMinutes=/.test(call.path),
    ),
  );

  await navigate('mode=live&fail=1');
  await check(includes('无法加载待办列表'));
  assert.equal(await evaluate(includes('核对 PO-2026-0418')), false);
  await evaluate(button('新建待办') + '.click()');
  await check("Boolean(document.querySelector('[role=dialog] form input'))");
  await check("Boolean(document.querySelector('[role=dialog] button[aria-label=截止日期]'))");
  const duePicker = "document.querySelector('[role=dialog] button[aria-label=截止日期]')";
  await evaluate(duePicker + '.click()');
  await check("Boolean(document.querySelector('[data-slot=calendar] button[data-day]:not(:disabled)'))");
  const selectedDay = await evaluate(`(() => {
    const day = document.querySelector('[data-slot=calendar] button[data-day]:not(:disabled)');
    const value = day.dataset.day;
    day.click();
    return value;
  })()`);
  await check(duePicker + ".textContent.trim() !== '选择日期'");
  assert.equal(await evaluate(duePicker + '.textContent.trim().replaceAll("/", "-")'), selectedDay.split('/').map((part, index) => index === 0 ? part : part.padStart(2, '0')).join('-'));
  await evaluate(duePicker + '.click()');
  await check("Boolean([...document.querySelectorAll('button')].find(b => b.textContent.trim() === '清除日期'))");
  await evaluate(button('清除日期') + '.click()');
  await check(duePicker + ".textContent.trim() === '选择日期'");
  await evaluate(duePicker + '.click()');
  await check("Boolean(document.querySelector('[data-slot=calendar] button[data-day]:not(:disabled)'))");
  await evaluate("document.querySelector('[data-slot=calendar] button[data-day]:not(:disabled)').click()");
  await evaluate(`(() => {
    const input = document.querySelector('[role=dialog] form input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Write through desktop bridge');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await evaluate(button('创建待办') + '.click()');
  await check(
    "window.taskFixtureCalls.some((call) => call.method === 'POST' && call.path === '/api/account/tasks')",
  );
  await check("Boolean(document.querySelector('[role=dialog] form [role=alert]'))");
  assert.equal(await evaluate("document.body.innerText.includes('已创建示例待办')"), false);
  await evaluate(button('取消') + '.click()');
  await evaluate(button('看板') + '.click()');
  await check(
    "Boolean(document.querySelector('[role=alert]')?.textContent.includes('暂时无法加载待办'))",
  );
  assert.equal(await evaluate(includes('核对 PO-2026-0418')), false);

  await call('Emulation.setTimezoneOverride', { timezoneId: 'UTC' });
  await navigate('mode=sample&midnight');
  await check(includes('核对 PO-2026-0418'));
  assert.deepEqual(await callLog(), []);
  const todayFilter = "document.querySelector('nav button[data-workspace-row=due_today]')";
  const demoTask = includes('跟进 Willow Co. 亚克力立牌 500 件报价');
  await check(`!!${todayFilter}`);
  await evaluate(`${todayFilter}.click()`);
  await check(`${todayFilter}?.getAttribute('aria-current')==='page' && !${demoTask}`);
  // Use the existing visibility-resume clock event; leave the route and filter intact.
  await evaluate("window.taskFixtureTime=Date.parse('2026-12-31T00:01:00Z'); document.dispatchEvent(new Event('visibilitychange'))");
  await check(demoTask);
  assert.match(await evaluate(`${todayFilter}.textContent.trim()`), /1$/);
  assert.deepEqual(await callLog(), []);
  await navigate('mode=empty');
  await check(includes('您可以直接新建待办'));
  assert.equal(await evaluate(includes('核对 PO-2026-0418')), false);
  assert.deepEqual(await callLog(), []);
  console.log(
    'Desktop Tasks: live bridge GET/POST, server failure, sample and empty states passed.',
  );
} finally {
  try { await browser?.close(); } finally {
    await vite.close();
    await rm(temp, { recursive: true, force: true });
  }
}
