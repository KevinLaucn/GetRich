import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const folder = await mkdtemp(join(tmpdir(), 'getrich-hmr-chrome-'));
const chrome = spawn(
  process.env.CHROME_BINARY ||
    (process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : 'chromium'),
  [
    '--headless',
    '--no-first-run',
    '--disable-background-networking',
    '--remote-debugging-port=0',
    '--user-data-dir=' + folder,
    'about:blank',
  ],
  { stdio: 'ignore' },
);
let ws;
try {
  let dev;
  for (let n = 0; n < 50; n++) {
    try {
      dev = (await readFile(join(folder, 'DevToolsActivePort'), 'utf8')).split('\n')[0];
      break;
    } catch {
      await wait(100);
    }
  }
  assert.ok(dev, 'Chromium did not start. Check CHROME_BINARY.');
  const [page] = await fetch('http://127.0.0.1:' + dev + '/json/list').then((r) => r.json());
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok, fail) => {
    ws.addEventListener('open', ok, { once: true });
    ws.addEventListener('error', fail, { once: true });
  });
  let id = 0;
  const call = (method, params = {}) =>
    new Promise((ok, fail) => {
      const seq = ++id;
      const read = ({ data }) => {
        const msg = JSON.parse(data);
        if (msg.id !== seq) return;
        ws.removeEventListener('message', read);
        if (msg.error) fail(msg.error);
        else ok(msg.result);
      };
      ws.addEventListener('message', read);
      ws.send(JSON.stringify({ id: seq, method, params }));
    });
  const evaluate = async (expression) => {
    const r = await call('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails)
      throw Error(r.exceptionDetails.exception?.description ?? 'Browser evaluation failed');
    return r.result.value;
  };

  const origin = new URL(process.env.GETRICH_BROWSER_BASE_URL || 'http://127.0.0.1:4431');
  assert(['localhost', '127.0.0.1'].includes(origin.hostname), 'local build fixture required');
  await call('Page.enable');
  await call('Network.enable');
  await call('Network.setBlockedURLs', { urls: ['https://*/*'] });
  await call('Page.addScriptToEvaluateOnNewDocument', {
    source: `{
   const email = sessionStorage.getItem('mail-draft-fixture-owner') || 'draft-owner@example.test';
   sessionStorage.setItem('fcj-demo-session-v1',JSON.stringify({email}));
   localStorage.setItem('fcj-account-profile:'+email,JSON.stringify({dataSource:sessionStorage.getItem('mail-draft-fixture-mode') || 'live'}));
   const originalFetch = window.fetch;
   window.mailFixtureWrites = [];
   window.fetch = (input, options) => {
     const req = input instanceof Request ? input : new Request(input,options);
     const path = new URL(req.url, location.origin).pathname;
     if (!path.startsWith('/api/')) return originalFetch(input, options);
     if (req.method !== 'GET') {
       window.mailFixtureWrites.push(path);
       return Promise.resolve(Response.json({error:'fixture_write_forbidden'},{status:403}));
     }
     const fixture = {
       '/api/account/session':{email,isSuperAdmin:true},
       '/api/integrations/nylas/mail/accounts':{accounts:[{id:'a'.repeat(64),email:'mailbox@example.test',provider:'google',canWrite:false}]},
       '/api/integrations/nylas/mail/inbox':{threads:[],nextCursor:null},
       '/api/integrations/nylas/mail/unread-count':{unreadCount:0},
       '/api/integrations/nylas/mail/total-count':{totalCount:0},
     };
     return Promise.resolve(Object.hasOwn(fixture,path) ? Response.json(fixture[path]) :
       Response.json({error:'fixture_not_found'},{status:404}));
   };
 }`,
  });
  const check = async (expression) => {
    for (let n = 0; n < 85; n++) {
      if (await evaluate(expression).catch(() => false)) return;
      await wait(100);
    }
    throw Error(
      'Not observed: ' +
        expression +
        ' / ' +
        (await evaluate('document.body.innerText.slice(0,1100)')),
    );
  };
  const byText = (label, selector = 'button') =>
    `[...document.querySelectorAll(${JSON.stringify(selector)})].find(el=>el.textContent.trim()===${JSON.stringify(label)})`;
  const click = async (expr) => {
    await check('!!(' + expr + ')');
    await evaluate('(' + expr + ').click()');
  };
  await call('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await call('Page.navigate', { url: new URL('/app/mail', origin).href });
  const nav = (label) =>
    `[...document.querySelectorAll('nav[aria-label=邮箱导航] button')].find(el=>el.querySelector('.workspace-nav-label')?.textContent===${JSON.stringify(label)})`;
  await check('!!(' + nav('所有邮件') + ')');
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('nav[aria-label=邮箱导航] .workspace-nav-label')]
    .map(el => el.textContent)`), [
    '重要', '其他', '收藏', '草稿', '已发送', '定时发送', '提醒',
    '所有邮件', '已归档', '垃圾邮件', '废纸篓',
  ]);
  for (const label of [
    '重要',
    '其他',
    '收藏',
    '草稿',
    '已发送',
    '所有邮件',
    '已归档',
    '垃圾邮件',
    '废纸篓',
  ])
    await check('!(' + nav(label) + ').disabled');
  await check('!(' + nav('共享') + ')');
  for (const mode of ['light', 'dark']) {
    await evaluate(`document.documentElement.classList.toggle('dark', ${mode === 'dark'})`);
    for (const label of ['定时发送', '提醒']) {
      const action = nav(label);
      await check(`(${action}).disabled && !(${action}).hasAttribute('data-glide-row')`);
      assert.notEqual(
        await evaluate(`getComputedStyle(${action}).color`),
        await evaluate(`getComputedStyle(${nav('收藏')}).color`),
      );
    }
  }
  await click(byText('写邮件'));
  const input = "document.querySelector('[data-slot=dialog-content] input[placeholder*=主题]')";
  const dialog = "document.querySelector('[data-slot=dialog-content][data-open]')";
  const editSubject = (subject) => evaluate(`{
    const input = ${input};
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(subject)});
    input.dispatchEvent(new Event('input',{bubbles:true}));
  }`);
  const localSubjects = `indexedDB.databases().then(databases =>
    !databases.some(db => db.name === 'getrich-mail-drafts') ? [] : new Promise((resolve, reject) => {
    const request = indexedDB.open('getrich-mail-drafts', 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const rows = db.transaction('drafts', 'readonly').objectStore('drafts').getAll();
      rows.onerror = () => reject(rows.error);
      rows.onsuccess = () => { db.close(); resolve(rows.result.map(row => row.composer.draft.name)); };
    };
  }))`;
  const close = `[...${dialog}.querySelectorAll('button')].find(button => button.getAttribute('aria-label') === '关闭')`;
  await check(`!!${input}`);
  assert.equal(await evaluate(`${dialog}.textContent.includes('保存本地草稿')`), false);
  assert.deepEqual(await evaluate(localSubjects), []);
  await editSubject('初稿');
  await check(`${input}?.value === '初稿' && !${input}.disabled && ${dialog}.hasAttribute('data-open')`);
  await check(`(${localSubjects}).then(names => names.join() === '初稿')`);
  await editSubject('本地草稿回归');
  await click(close);
  await check("!document.querySelector('[data-slot=dialog-content][data-open]')");
  await click(nav('草稿'));
  await check(
    "location.search === '?tab=drafts' && document.body.innerText.includes('本地草稿回归')",
  );
  assert.deepEqual(await evaluate('window.mailFixtureWrites'), []);
  await call('Page.reload');
  await check(
    "location.search === '?tab=drafts' && document.body.innerText.includes('本地草稿回归')",
  );
  await click(byText('本地草稿回归'));
  await check(
    "document.querySelector('[data-slot=dialog-content] input[placeholder*=主题]')?.value==='本地草稿回归'",
  );
  assert.deepEqual(await evaluate('window.mailFixtureWrites'), []);
  await evaluate(
    "sessionStorage.setItem('mail-draft-fixture-owner','different-owner@example.test')",
  );
  await call('Page.reload');
  const isolatedDrafts = `location.search === '?tab=drafts' &&
    document.querySelector('[aria-label="本地草稿"]')?.innerText.includes('暂无草稿') &&
    !document.body.innerText.includes('本地草稿回归')`;
  await check(isolatedDrafts);
  assert.deepEqual(await evaluate(localSubjects), ['本地草稿回归']);
  await call('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await check(isolatedDrafts);
  assert.deepEqual(await evaluate('window.mailFixtureWrites'), []);
  await call('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await evaluate("sessionStorage.setItem('mail-draft-fixture-mode','example')");
  await call('Page.navigate', { url: new URL('/app/mail', origin).href });
  await check(`(${nav('定时发送')}).disabled && (${nav('提醒')}).disabled && !(${nav('共享')})`);
  console.log(
    'Passed: preserved sidebar, no manual draft button, nonblocking autosave, flush on close, reload, account isolation and narrow screen; no provider writes.',
  );
} finally {
  ws?.close();
  chrome.kill();
  await wait(250);
  await rm(folder, { recursive: true, force: true }).catch(() => {});
}
