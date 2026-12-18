import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const folder = await mkdtemp(join(tmpdir(), 'getrich-crm-'));
const origin = (process.env.GETRICH_PREVIEW_URL || 'http://localhost:4178').replace(/\/$/, '');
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
  await call('Page.enable');
  await call('Network.enable');
  await call('Network.setBlockedURLs', { urls: ['*://*/api/*', 'https://*/*'] });
  ws.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.method !== 'Fetch.requestPaused') return;
    const { requestId, request } = message.params;
    const url = new URL(request.url);
    const localAsset = url.origin === origin && !url.pathname.startsWith('/api/');
    ws.send(
      JSON.stringify({
        id: ++id,
        method: localAsset ? 'Fetch.continueRequest' : 'Fetch.failRequest',
        params: localAsset ? { requestId } : { requestId, errorReason: 'BlockedByClient' },
      }),
    );
  });
  await call('Fetch.enable', { patterns: [{ urlPattern: 'http://*' }] });

  await call('Page.addScriptToEvaluateOnNewDocument', {
    source: `{
      const email='crm@example.test';
      sessionStorage.setItem('fcj-demo-session-v1', JSON.stringify({email}));
      localStorage.setItem('fcj-account-profile:'+email, JSON.stringify({dataSource:'live'}));
      const key='fcj-crm-live-v1:'+encodeURIComponent(email);
      if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({
         sources:[{id:'s1',name:'CRM原来源'}], levels:[{id:'l1',name:'CRM原等级'}],
         contacts:[{id:'r1',type:'contact',name:'CRM验证客户',sourceId:'s1',levelId:'l1',contact:'person@example.test'}],companies:[]}));
      const native=window.fetch;
      window.fetch=(uri,init)=>{
        const target = typeof uri === 'string' ? uri : uri instanceof Request ? uri.url : uri instanceof URL ? uri.href : String(uri);
        const pathname=new URL(target,location.origin).pathname;
        if(pathname==='/api/account/session') return Promise.resolve(Response.json({email,isSuperAdmin:true}));
        if(pathname.startsWith('/api/')) return Promise.resolve(Response.json({error:'not_available'},{status:404}));
        return native(uri,init);
      };
    }`,
  });
  async function check(expression) {
    for (let i = 0; i < 100; i++) {
      if (await evaluate(expression).catch(() => false)) return;
      await wait(60);
    }
    throw Error(
      'Not observed: ' +
        expression +
        ' / ' +
        (await evaluate('document.body.innerText')).slice(-2500),
    );
  }
  const button = (name, scope = 'document') =>
    '[...' +
    scope +
    '.querySelectorAll("button")].find(x=>x.textContent.trim()===' +
    JSON.stringify(name) +
    ')';
  async function input(sel, val) {
    await evaluate(
      '(()=>{const x=document.querySelector(' +
        JSON.stringify(sel) +
        ');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(x,' +
        JSON.stringify(val) +
        ');x.dispatchEvent(new Event("input",{bubbles:true}));})()',
    );
  }
  await call('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await call('Page.navigate', { url: origin + '/app/settings/crm' });
  await check('!!document.querySelector(\'[aria-label="管理客户来源"]\')');
  assert.ok(await evaluate('document.body.innerText.includes("未接入")'));
  await evaluate('document.querySelector(\'[aria-label="管理客户来源"]\').click()');
  await check("!!document.querySelector('[role=dialog][data-open]')");
  assert.ok(
    await evaluate(
      'document.querySelector(\'[aria-label="CRM原来源仍有客户使用，不能删除"]\').disabled',
    ),
  );
  await evaluate('document.querySelector(\'[aria-label="重命名CRM原来源"]\').click()');
  await input('[aria-label="来源名称"]', 'CRM修订来源');
  await evaluate(button('保存') + '.click()');
  await check(
    '!document.querySelector(\'[role=dialog][data-open]\') && document.body.innerText.includes("CRM修订来源")',
  );
  const beforeReload = await evaluate('performance.timeOrigin');
  await call('Page.reload');
  await check(`performance.timeOrigin !== ${beforeReload} && document.body.innerText.includes("CRM修订来源")`);
  await evaluate(
    "window.dispatchEvent(new KeyboardEvent('keydown',{key:'k',code:'KeyK',bubbles:true,ctrlKey:true,metaKey:true}))",
  );
  await check('!!document.querySelector(\'[aria-label="搜索工作台"]\')');
  await input('[aria-label="搜索工作台"]', 'person@example.test');
  await check('document.body.innerText.includes("CRM验证客户")');
  await evaluate(
    '[...document.querySelectorAll(".search-results button")].find(x=>x.textContent.includes("CRM验证客户")).click()',
  );
  await check(
    'location.pathname==="/app/contacts" && !!document.querySelector(\'[aria-label="关闭客户详情"]\')',
  );
  assert.ok(
    await evaluate(
      'document.querySelector("[role=dialog][data-open]").textContent.includes("CRM修订来源")',
    ),
  );
  assert.ok(
    await evaluate(
      'document.querySelector("[role=dialog][data-open]").textContent.includes("客户资料仅保存在当前浏览器")',
    ),
  );
  assert.ok(await evaluate('!!' + button('编辑资料')));
  const point = await evaluate(`(async () => {
    const close = document.querySelector('[aria-label="关闭客户详情"]');
    const sheet = close.closest('[role=dialog]');
    await Promise.all(sheet.getAnimations().map((animation) => animation.finished));
    const box = close.getBoundingClientRect();
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    if (!close.contains(document.elementFromPoint(x, y))) throw Error('Close button is not clickable');
    return { x, y };
  })()`);
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  await wait(160);
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  await check('!document.querySelector("[role=dialog][data-open]")');
  await call('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await evaluate('document.documentElement.classList.add("dark")');
  async function openContactEditor() {
    await evaluate(
      "window.dispatchEvent(new KeyboardEvent('keydown',{key:'k',code:'KeyK',bubbles:true,ctrlKey:true,metaKey:true}))",
    );
    await check('!!document.querySelector(\'[aria-label="搜索工作台"]\')');
    await input('[aria-label="搜索工作台"]', 'CRM验证客户');
    await check('!!document.querySelector(".search-results button")');
    await evaluate('document.querySelector(".search-results button").click()');
    await check('!!document.querySelector(\'[aria-label="关闭客户详情"]\')');
    await evaluate(button('编辑资料') + '.click()');
    await check('!!document.querySelector("#customer-name")');
  }
  await openContactEditor();
  await input('#customer-name', '本页未保存的名称');
  // Simulate the storage event delivered after another tab saves the same contact.
  const key = 'fcj-crm-live-v1:' + encodeURIComponent('crm@example.test');
  await evaluate(`(() => {
    const key = ${JSON.stringify(key)};
    const oldValue = localStorage.getItem(key);
    const crm = JSON.parse(oldValue);
    crm.contacts[0].note = '来自另一页的备注';
    const newValue = JSON.stringify(crm);
    localStorage.setItem(key, newValue);
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue, storageArea: localStorage }));
  })()`);
  await evaluate(button('保存联系人') + '.click()');
  const contact = `JSON.parse(localStorage.getItem(${JSON.stringify(key)})).contacts[0]`;
  assert.equal(await evaluate(contact + '.note'), '来自另一页的备注');
  await check('document.body.innerText.includes("客户资料已更新")');
  assert.equal(await evaluate('document.querySelector("#customer-name").value'), '本页未保存的名称');
  await evaluate(button('取消', 'document.querySelector("form:has(#customer-name)")') + '.click()');
  await check('!document.querySelector("#customer-name")');
  await openContactEditor();
  assert.equal(await evaluate('document.querySelector("#customer-note").value'), '来自另一页的备注');
  await input('#customer-name', '重新打开后修改');
  await evaluate(button('保存联系人') + '.click()');
  await check('!document.querySelector("#customer-name")');
  assert.equal(await evaluate(contact + '.name'), '重新打开后修改');
  assert.equal(await evaluate(contact + '.note'), '来自另一页的备注');
  console.log(
    'CRM fixture: source renaming persists across refresh, referenced deletion is disabled, contact search opens editable live-data sheet on desktop and narrow repeat selection.',
  );
} finally {
  ws?.close();
  chrome.kill();
  await wait(250);
  await rm(folder, { recursive: true, force: true }).catch(() => {});
}
