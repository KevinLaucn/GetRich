import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const desktopAccountOnly = process.argv.includes('--desktop-account-only');
const webAccountOnly = process.argv.includes('--web-account-only');
const startupOnly = process.argv.includes('--startup-only');
const accountOnly = desktopAccountOnly || webAccountOnly;
const testDesktopDefault = desktopAccountOnly && process.env.GETRICH_DESKTOP_UNFLAGGED !== '1';
let suppliedUrl = process.env.GETRICH_PREVIEW_URL;
let embeddedPreview;
if (accountOnly && !suppliedUrl) {
  // CI serves the exact dist emitted by Tauri's beforeBuildCommand, not an
  // account-API-enabled development preview. No real backend is contacted.
  const root = resolve(process.env.GETRICH_DESKTOP_DIST ||
    fileURLToPath(new URL('../../dist/', import.meta.url)));
  const index = await readFile(join(root, 'index.html'));
  const mime = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2' };
  embeddedPreview = createServer(async (req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (path.startsWith('/api/')) { res.writeHead(503).end(); return; }
    const target = resolve(root, '.' + path);
    if (!target.startsWith(root + sep) && target !== root) { res.writeHead(403).end(); return; }
    try {
      const bytes = await readFile(target);
      res.writeHead(200, { 'content-type': mime[extname(target)] || 'application/octet-stream' }).end(bytes);
    } catch {
      if (path.startsWith('/assets/')) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(index);
    }
  });
  await new Promise((ok, fail) => embeddedPreview.once('error', fail).listen(0, '127.0.0.1', ok));
  suppliedUrl = 'http://127.0.0.1:' + embeddedPreview.address().port;
}
assert.ok(suppliedUrl, 'Specify an isolated account-API Vite preview with GETRICH_PREVIEW_URL');
const { origin, hostname, port } = new URL(suppliedUrl);
assert.ok(['127.0.0.1', 'localhost'].includes(hostname) && port && port !== '4178');
const tmp = await mkdtemp(join(tmpdir(), 'getrich-settings-routes-'));
const windowsChrome = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)
  .flatMap(root => [join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'), join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')])
  .find(existsSync);
const binary = process.env.CHROME_BINARY ||
  (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'chromium');
const chrome = spawn(process.platform === 'win32' && !process.env.CHROME_BINARY ? windowsChrome || binary : binary, [
  '--headless',
  '--no-first-run',
  '--no-proxy-server',
  '--disable-background-networking',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
  '--remote-debugging-port=0',
  '--window-size=1440,900',
  '--user-data-dir=' + tmp,
  'about:blank',
], { stdio: 'ignore' });
let socket;

try {
  let debuggerPort;
  for (let i = 0; i < 100 && !debuggerPort; i++) {
    try {
      [debuggerPort] = (await readFile(join(tmp, 'DevToolsActivePort'), 'utf8')).split('\n');
    } catch {
      if (chrome.exitCode !== null) break;
      await wait(50);
    }
  }
  assert.ok(debuggerPort, 'isolated Chromium did not start');
  const [page] = await fetch('http://127.0.0.1:' + debuggerPort + '/json/list').then(r => r.json());
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await Promise.race([once(socket, 'open'), wait(4000, undefined, { ref: false }).then(() => assert.fail('CDP connection timed out'))]);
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
        // Page.reload may briefly invalidate the previous execution context.
        if (!/Inspected target navigated or closed|Execution context was destroyed|Cannot find context with specified id/.test(String(error))) throw error;
      }
      await wait(35);
    }
    assert.fail('not observed: ' + expression + ' / ' +
      JSON.stringify(await evaluate('({ requests: window.settingsRequests, page: document.body?.innerText.slice(-1000) })')));
  }

  await call('Page.enable');
  await call('Network.enable');
  await call('Network.setBlockedURLs', { urls: [origin + '/api/*', 'https://*/*'] });
  const measureOnly = process.env.GETRICH_SETTINGS_MEASURE_ONLY === '1';
  await call('Page.addScriptToEvaluateOnNewDocument', { source: `{
    const email = 'settings-sections@example.test';
    const server = 'https://settings.example.test';
    const isDesktop = new URL(location.href).searchParams.has('desktop');
    if (!${testDesktopDefault}) localStorage.setItem('fcj-account-profile:' + email, JSON.stringify({ dataSource: 'live' }));
    const realFetch = window.fetch;
    const requests = window.settingsRequests = [];
    const preferenceWrites = window.settingsPreferenceWrites = [];
    const nativeReads = window.settingsNativeReads = [];
    const crmQueries = window.fixtureCrmQueries = [];

    const fixtureSettings = {
      launchAtStartup: false, minimizeToTrayOnClose: true, restoreWindowOnStartup: true,
      syncMode: 'smart', syncHistoryRange: 'days90', updateChannel: 'stable',
    };
    const isMember = new URL(location.href).searchParams.has('member');
    const settingsUnavailable = new URL(location.href).searchParams.has('prefs-unavailable');
    const settingsWriteDenied = new URL(location.href).searchParams.has('prefs-write-denied');
    const prefs = JSON.parse(sessionStorage.getItem('fixture-mail-preferences') || 'null') || {
      browserNotificationsEnabled: false, chatNotificationsEnabled: true,
      mailAutoArchiveOnSend: false, mailBlockTrackersEnabled: false, mailBlockedSenders: [],
      mailDefaultReplyMode: 'replyAll', mailDefaultSendAccount: 'primary',
      mailNotificationPreview: true, mailNotificationScope: 'all', mailNotificationSound: false,
      mailNotificationsEnabled: false, mailOpenTrackingEnabled: true,
      mailRemoteImagesEnabled: false, mailRemoteImagesMode: 'never', mailUndoSendSeconds: 10,
      quietHoursEnabled: false, quietHoursEnd: '08:00', quietHoursStart: '22:00',
    };
    const fixtures = {
      '/api/account/session': { email, isSuperAdmin: !isMember },
      '/api/account/mail-preferences': ${accountOnly} ? prefs : {},
      '/api/account/agent/providers': { items: [] },
      '/api/account/agent/preferences': {},
      '/api/account/agent/sessions': { items: [], hasMore: false, nextCursor: null },
      '/api/account/integrations/lifecycle': { integrations: [] },
      '/api/account/integrations/frankfurter': { enabled: false },
      '/api/account/integrations/zernio/status': { state: 'not_configured' },
      '/api/account/integrations/nylas/configuration': { configured: false, enabled: true },
      '/api/integrations/nylas/mail/accounts': { accounts: [] },
      '/api/integrations/nylas/status': { configured: null, callbackUrl: '', managed: true, trackingAvailable: true },
    };
    const fixtureFor = (path) => Object.hasOwn(fixtures, path)
      ? { status: 200, body: fixtures[path] }
      : { status: 404, body: { error: 'settings_fixture_unavailable' } };
    window.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return realFetch(input, init);
      requests.push(url.pathname);
      if (${startupOnly} && url.pathname === '/api/account/session') {
        const status = await new Promise(resolve => { window.releaseFixtureSession = resolve; });
        if (status === 401) return Response.json({error:'unauthorized'}, {status:401});
      }
      if (${webAccountOnly} && url.pathname === '/api/account/mail-preferences') {
        if (settingsUnavailable) return Response.json({error:'database_unavailable'}, {status:503});
        if (request.method === 'PATCH') {
          const patch = await request.json();
          preferenceWrites.push(patch);
          if (settingsWriteDenied) return Response.json({error:'forbidden'}, {status:403});
          Object.assign(prefs, patch);
          sessionStorage.setItem('fixture-mail-preferences', JSON.stringify(prefs));
        }
      }
      if (url.pathname === '/api/account/crm/search') {
        const term = url.searchParams.get('q');
        crmQueries.push(term);
        if (term === '延迟') return new Promise((resolve, reject) => {
          request.signal.addEventListener('abort', () => {
            window.fixtureCrmAborted = true;
            reject(request.signal.reason);
          }, {once:true});
        });
        if (term === '错误') return Promise.resolve(Response.json({ error: 'crm_database_unavailable' }, { status: 503 }));
        return Promise.resolve(Response.json({items: term === '包装' ? [{
          id: '00000000-0000-4000-8000-000000000099', name: '测试包装公司', type: 'company',
        }] : []}));
      }
      const { status, body } = fixtureFor(url.pathname);
      return Promise.resolve(Response.json(body, { status }));
    };
    if (isDesktop) {
      window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
        if (command === 'desktop_bootstrap_state') return { activeServer: server, activeAccount: [server, email] };
        if (command === 'desktop_restore_session') return true;
        if (command === 'desktop_http_request') {
          if (args.serverUrl !== server) throw Error('Unexpected desktop target');
          const pathname = new URL(args.request.path, server).pathname;
          requests.push(pathname);
          if (${desktopAccountOnly} && pathname === '/api/account/mail-preferences') {
            if (settingsUnavailable) return { status: 503, body: JSON.stringify({error:'database_unavailable'}), headers: {'content-type':'application/json'} };
            if (args.request.method === 'PATCH') {
              const patch = JSON.parse(args.request.body);
              preferenceWrites.push(patch);
              if (settingsWriteDenied) return {status:403,body:JSON.stringify({error:'forbidden'}),headers:{'content-type':'application/json'}};
              Object.assign(prefs, patch);
              sessionStorage.setItem('fixture-mail-preferences', JSON.stringify(prefs));
            }
          }
          const { status, body } = fixtureFor(pathname);
          return { status, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
        }
        nativeReads.push(command);
        if (command === 'desktop_get_settings') return fixtureSettings;
        if (command === 'desktop_save_settings') {
          return new Promise(resolve => {
            window.releaseDesktopSave = () => {
              Object.assign(fixtureSettings, args.settings);
              resolve({ ...fixtureSettings });
            };
          });
        }
        if (command === 'desktop_backup_database') {
          return new Promise((resolve, reject) => {
            window.releaseDesktopBackup = (error) => {
              if (error) reject(Error(error));
              else resolve('fixture-old-account-backup.db');
            };
          });
        }
        if (command === 'desktop_storage_stats') {
          return new Promise(resolve => {
            window.releaseStorageStats = () => resolve({
              installRoot: 'Fixture install', dataRoot: 'Fixture storage', databaseBytes: 1024,
              attachmentsBytes: 1024, totalCacheBytes: 2048,
            });
          });
        }
        if (command === 'desktop_sync_status') return { phase: 'completed', syncedThreads: 42 };
        if (command === 'desktop_update_status') return { state: 'idle', currentVersion: '0.0.0-fixture' };
        if (command === 'desktop_about_info') return { version: '0.0.0-fixture', os: 'Windows fixture', arch: 'amd64', apiVersion: '1', schemaVersion: 1 };
        return null;
      } };
    }
    if (${accountOnly}) {
      window.fixtureEventSources = [];
      window.EventSource = class {
        constructor(url) { window.fixtureEventSources.push(String(url)); }
        addEventListener() {}
        close() {}
      };
    }
  }` });
  const heading = (title) => `[...document.querySelectorAll('h1,h2')].some(e => e.textContent.trim() === ${JSON.stringify(title)})`;
  const txt = (title) => `document.body.innerText.includes(${JSON.stringify(title)})`;
  const nav = '[aria-label="设置分类"]';
  const click = (title) => evaluate(`[...document.querySelectorAll('${nav} button,${nav} a')].find(e => e.textContent.trim() === ${JSON.stringify(title)}).click()`);
  const navigate = (path) => call('Page.navigate', { url: origin + path });
  const applicationRequests = () => evaluate('settingsRequests');
  const nativeReads = () => evaluate('settingsNativeReads');
  if (startupOnly) {
    assert.ok(webAccountOnly, 'startup check requires the real web account API build');
    const loader = 'document.querySelector(\'main[aria-label="正在加载工作台"]\')';
    await navigate('/app/settings/mail');
    await until(`Boolean(${loader}?.querySelector('[data-slot=spinner]')) && typeof releaseFixtureSession==='function'`);
    await until("performance.getEntriesByType('resource').some(r=>/\\/App-[^/]+\\.js$/.test(r.name))");
    assert.deepEqual(await applicationRequests(), ['/api/account/session'], 'private page API must not run before session confirmation');
    assert.equal(await evaluate(`!!${loader} && !document.querySelector('[aria-label="设置分类"]')`), true);
    await evaluate('releaseFixtureSession(200)');
    await until(heading('发送设置'));
    await call('Page.reload');
    await until(`Boolean(${loader}?.querySelector('[data-slot=spinner]')) && typeof releaseFixtureSession==='function'`);
    assert.deepEqual(await applicationRequests(), ['/api/account/session']);
    await evaluate('releaseFixtureSession(401)');
    await until("location.pathname==='/sign-in' && !document.querySelector('main[aria-label=正在加载工作台]')");
    assert.equal(await evaluate("!!document.querySelector('[aria-label=设置分类]')"), false);
    console.info('Refresh: descriptive startup spinner, shell preloaded during session verification, private APIs gated; unauthorized refresh returns to sign-in.');
    process.exitCode = 0;
  } else if (accountOnly) {
    const prefPath = '/api/account/mail-preferences';
    const modeQuery = desktopAccountOnly ? '?desktop=1' : '?fixture=1';
    const option = label => `document.querySelector('button[aria-label^="${label}："]')`;
    const undo = option('撤销发送');
    await navigate('/app/settings/mail' + modeQuery);
    await until(heading('发送设置'));
    await until(`${undo}?.textContent.includes('10 秒') && !${undo}.disabled`);
    for (const label of ['默认发件账户','默认回复方式','默认发送动作','加载外链图片']) {
      assert.equal(await evaluate(`Boolean(${option(label)}) && !${option(label)}.disabled`), true, label);
    }
    assert.ok((await applicationRequests()).includes(prefPath));
    assert.equal(await evaluate("document.querySelector('[aria-label=阻止邮件追踪]')?.getAttribute('aria-checked')"), 'false');
    await evaluate(undo + '.click()');
    const choose = "[...document.querySelectorAll('[role=menuitemradio]')].find(el=>el.textContent.trim()==='3 秒')";
    await until(`Boolean(${choose})`);
    await evaluate(choose + '.click()');
    await until(`${undo}?.textContent.includes('3 秒') && !${undo}.disabled`);
    assert.deepEqual(await evaluate('settingsPreferenceWrites'), [{mailUndoSendSeconds: 3}]);
    if (desktopAccountOnly) assert.deepEqual(await evaluate('fixtureEventSources'), [], 'desktop must not open browser SSE');
    await call('Page.reload');
    await until(`${undo}?.textContent.includes('3 秒') && !${undo}.disabled`);
    assert.deepEqual(await evaluate('settingsPreferenceWrites'), [], 'restart reads the saved server value, without writing defaults');
    await navigate('/app/settings/notifications' + modeQuery);
    const notification = "document.querySelector('[aria-label=新邮件通知]')";
    await until(`${notification}?.getAttribute('aria-checked')==='false' && !${notification}.disabled`);
    await evaluate(notification + '.click()');
    await until(`${notification}?.getAttribute('aria-checked')==='true' && !${notification}.disabled`);
    assert.deepEqual(await evaluate('settingsPreferenceWrites'), [{mailNotificationsEnabled:true}]);
    await call('Page.reload');
    await until(`${notification}?.getAttribute('aria-checked')==='true' && !${notification}.disabled`);
    assert.deepEqual(await evaluate('settingsPreferenceWrites'), []);
    await navigate('/app/settings/webhook' + modeQuery);
    await until(txt('配置 Nylas Webhook'));
    await navigate('/app/settings/webhook' + modeQuery + '&member=1');
    await until(txt('请联系管理员配置 Nylas Webhook。'));
    assert.equal(await evaluate("[...document.querySelectorAll('a,button')].some(el=>el.textContent.trim()==='配置 Nylas Webhook')"), false);
    await navigate('/app/settings/mail' + modeQuery + '&prefs-write-denied=1');
    await until(`${undo}?.textContent.includes('3 秒') && !${undo}.disabled`);
    await evaluate(undo+'.click()');
    const denied = "[...document.querySelectorAll('[role=menuitemradio]')].find(el=>el.textContent.trim()==='10 秒')";
    await until(`Boolean(${denied})`);
    await evaluate(denied+'.click()');
    await until(txt('未能保存邮件偏好，请重试。'));
    assert.equal(await evaluate(`${undo}?.textContent.includes('3 秒')`), true);
    assert.deepEqual(await evaluate('settingsPreferenceWrites'), [{mailUndoSendSeconds:10}]);
    await navigate('/app/settings/mail' + modeQuery + '&prefs-unavailable=1');
    await until(txt('未能加载邮件设置。'));
    assert.equal(await evaluate(undo + '?.disabled'), true);
    assert.deepEqual(await evaluate('settingsPreferenceWrites'), []);
    console.info((desktopAccountOnly ? 'Desktop' : 'Web') + ' mail and notification settings: non-default server values, enabled controls, exactly one PATCH per change, reload persistence, admin/member boundary, denied write and failed-read lock.' + (desktopAccountOnly ? ' No Web SSE.' : ''));
    process.exitCode = 0;
  } else {
  const scripts = await (async () => {
    await navigate('/app/settings/account');
    await until(heading('个人资料'));
    await until('settingsRequests.length >= 4');
    return evaluate(`performance.getEntriesByType('resource').filter(r => /\\.js$/.test(r.name))
      .map(r => ({ name: new URL(r.name).pathname.split('/').at(-1), decodedBytes: r.decodedBodySize }))`);
  })();
  const cold = { jsFiles: scripts.length, decodedBytes: scripts.reduce((n, x) => n + x.decodedBytes, 0),
    settingsScript: scripts.find(x => x.name.startsWith('SettingsPage-')), applicationRequests: await applicationRequests() };
  console.info('cold account:', JSON.stringify(cold));
  assert.ok(cold.settingsScript?.decodedBytes > 0, 'benchmark requires a production-configured Vite preview');
  if (!measureOnly) {
    assert.ok(cold.settingsScript.decodedBytes < 80_000, 'account includes unrelated settings modules');
    assert.ok(!scripts.some(({ name }) => /^(?:ConnectionsSettings|ChannelSettings|MailboxSettings|CRMSettings|DesktopSettings|NotificationSettings|ShippingSettingsDialogs|CommerceSettingsDialogs)-/.test(name)),
      'an unselected settings module loaded for Account');
    assert.ok(!scripts.some(({ name }) => /^(?:GlobalSearch|WorkbenchAssistant|DesktopUpdateDialog|ContactProfile|validation-registry-)/.test(name)),
      'account landing should not load unopened feature code or API validator families');
    assert.ok(!cold.applicationRequests.includes('/api/account/integrations/lifecycle'), 'directory should not request the service catalog');
    assert.ok(!cold.applicationRequests.includes('/api/account/chat/inbox/configuration'), 'channel settings fetched with Account');
    assert.ok(!cold.applicationRequests.some((path) => path.startsWith('/api/account/crm/')), 'settings cold start must not request CRM data');


    // Stall the section asset, not the whole page, to prove navigation remains usable.
    const paused = [];
    socket.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.method === 'Fetch.requestPaused') paused.push(msg.params.requestId);
    });
    await call('Fetch.enable', { patterns: [{ urlPattern: origin + '/assets/ConnectionsSettings-*.js' }] });
    await click('服务连接');
    await until(heading('服务连接'));
    await until('document.querySelector(\'[aria-label="正在加载此项设置"]\') !== null');
    assert.equal(await evaluate(`document.querySelector('${nav}') !== null`), true);
    assert.equal((await applicationRequests()).includes('/api/account/integrations/lifecycle'), false);
    await click('安全');
    await until(heading('安全'));
    await call('Fetch.disable');
    await click('服务连接');
    await until('settingsRequests.includes("/api/account/integrations/lifecycle")');
    assert.ok(paused.length > 0, 'browser should fetch the split section only on first visit');
    await evaluate('history.back()');
    await until(heading('安全'));
    await evaluate('history.forward()');
    await until(heading('服务连接'));
    assert.equal((await applicationRequests()).filter(x => x === '/api/account/integrations/lifecycle').length, 1,
      'back/forward must reuse fresh section data');

    const assistantReads = () => evaluate('settingsRequests.filter(path => path.startsWith("/api/account/agent/"))');
    assert.deepEqual(await assistantReads(), [], 'opening Settings never starts hidden assistant requests');
    const assistantButton = 'document.querySelector(\'button[aria-label="招财 AI"]\')';
    await evaluate(assistantButton + '.click()');
    await until('settingsRequests.filter(path => path.startsWith("/api/account/agent/")).length === 3');
    await until("performance.getEntriesByType('resource').some(r => r.name.includes('/WorkbenchAssistant-'))");
    await until("performance.getEntriesByType('resource').some(r => r.name.includes('/validation-registry-assistant.gen-'))");
    const firstAssistantRead = await assistantReads();
    assert.deepEqual([...firstAssistantRead].sort(), [
      '/api/account/agent/preferences', '/api/account/agent/providers', '/api/account/agent/sessions',
    ]);
    await evaluate('document.querySelector(\'button[aria-label="收起上下文面板"]\').click()');
    await evaluate(assistantButton + '.click()');
    await until(assistantButton + '.getAttribute("aria-pressed")==="true"');
    assert.deepEqual(await assistantReads(), firstAssistantRead, 'reopening a fresh assistant only reuses existing reads');

    const input = "document.querySelector('input[aria-label=搜索工作台]')";
    const searchButton = "document.querySelector('button[aria-label=搜索],button[aria-label=全局搜索]')";
    const typeCrm = (value) => evaluate(`(() => {
      const input = ${input};
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(value)});
      input.dispatchEvent(new Event('input',{bubbles:true}));
    })()`);
    await until(`!!${searchButton}`);
    await evaluate(searchButton + '.click()');
    await until(`!!${input}`);
    assert.deepEqual(await evaluate('fixtureCrmQueries'), [], 'blank search shows modules without CRM network access');
    await typeCrm('延迟');
    await until('fixtureCrmQueries.includes("延迟")');
    await typeCrm('错误');
    await until('fixtureCrmAborted === true');
    await until(txt('未能搜索客户'));
    await typeCrm('包装');
    await until(txt('测试包装公司'));
    await until("performance.getEntriesByType('resource').some(r => r.name.includes('/validation-registry-crm.gen-'))");
    assert.deepEqual(await evaluate('fixtureCrmQueries'), ['延迟', '错误', '包装']);
    assert.ok(!(await applicationRequests()).includes('/api/account/crm/snapshot'));
    await evaluate(`document.querySelector('[data-workspace-row="00000000-0000-4000-8000-000000000099"]').click()`);
    await until("location.pathname.includes('00000000-0000-4000-8000-000000000099') && location.href.includes('company')");

    await call('Emulation.setDeviceMetricsOverride', { width: 520, height: 820, deviceScaleFactor: 1, mobile: false });
    await navigate('/app/settings');
    await until(`document.querySelector('${nav}') !== null`);
    assert.equal(await evaluate(heading('个人资料')), false, 'narrow directory must not mount hidden Account settings');
    await click('账号');
    await until(heading('个人资料'));
    await call('Emulation.clearDeviceMetricsOverride');
    await navigate('/app/mail');
    await until('settingsRequests.includes("/api/integrations/nylas/mail/accounts")');
    await until(`!!${searchButton}`);
    const mailReads = await applicationRequests();
    assert.ok(!mailReads.includes('/api/account/crm/snapshot'),
      'mail cold start must not request CRM snapshot: ' + mailReads.join(', '));
  }

  await navigate('/app/settings/desktop-general?desktop=1');
  await until(heading('桌面客户端常规'));
  await until('settingsNativeReads.includes("desktop_get_settings")');
  const initialNative = await nativeReads();
  console.info('desktop General IPC:', JSON.stringify(initialNative));
  if (!measureOnly) {
    const routeSpecific = ['desktop_get_settings', 'desktop_storage_stats', 'desktop_sync_status', 'desktop_about_info'];
    assert.deepEqual(initialNative.filter(x => routeSpecific.includes(x)), ['desktop_get_settings']);
    assert.ok(!(await applicationRequests()).some((path) => path.startsWith('/api/account/crm/')), 'desktop cold settings must not request CRM data');
    await click('数据与存储');
    await until('typeof releaseStorageStats === "function"');
    await click('本地同步');
    await until(txt('已入库 42 个线程'));
    assert.equal((await nativeReads()).filter(x => x === 'desktop_get_settings').length, 1,
      'fresh native settings are shared by General and Sync');
    await evaluate('releaseStorageStats()');
    assert.equal(await evaluate(txt('Fixture storage')), false, 'late storage completion must not replace Sync');
    await click('数据与存储');
    await until(txt('Fixture storage'));
    assert.equal((await nativeReads()).filter(x => x === 'desktop_storage_stats').length, 1,
      'reopening Storage renders cached completed statistics without another disk walk');
    await click('关于');
    await until(txt('Windows fixture'));
    assert.equal((await nativeReads()).filter(x => x === 'desktop_about_info').length, 1);
    const generalSwitch = "document.querySelector('section[aria-labelledby=desktop-general] [role=switch]')";
    const syncMode = "document.querySelector('select[aria-label=同步模式]')";
    const backup = "[...document.querySelectorAll('button')].find(e => e.textContent.trim() === '备份数据库')";
    await click('常规');
    await until(`${generalSwitch} && !${generalSwitch}.disabled`);
    await evaluate(`${generalSwitch}.click()`);
    await until('typeof releaseDesktopSave === "function"');
    await click('本地同步');
    await until(`${syncMode}?.disabled === true`);
    await click('数据与存储');
    await until(`${backup} && !${backup}.disabled`);
    await evaluate(`${backup}.click()`);
    await until('typeof releaseDesktopBackup === "function"');
    await until(`${backup}?.disabled === true`);
    await click('常规');
    await evaluate('releaseDesktopSave()');
    await until(`${generalSwitch}?.getAttribute('aria-checked') === 'true' && !${generalSwitch}.disabled`);
    await click('本地同步');
    await until(`${syncMode} && !${syncMode}.disabled`);
    // Tauri commands may finish after the renderer's account/server context has changed.
    await evaluate(`localStorage.setItem('getrich.desktop.activeServer', 'https://another-fixture.test'); releaseDesktopBackup()`);
    await click('数据与存储');
    await until(`${backup} && !${backup}.disabled`);
    assert.equal(await evaluate(txt('fixture-old-account-backup.db')), false, 'obsolete backup must not notify the current scope');
    console.info('passed independent settings assets, sidebar during slow load, fresh section cache/history, narrow directory, and native request isolation');
  }
  }
} finally {
  socket?.close();
  if (chrome.exitCode === null) {
    const exited = once(chrome, 'exit');
    chrome.kill('SIGTERM');
    await exited;
  }
  embeddedPreview?.close();
  await rm(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
