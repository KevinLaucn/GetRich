import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const folder = await mkdtemp(join(tmpdir(), 'getrich-integrations-'));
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
  await call('Page.addScriptToEvaluateOnNewDocument', {
    source: `{
      const email='zernio@example.test';
      const dataSource=sessionStorage.getItem('fixture-mode')||'live';
      sessionStorage.setItem('fcj-demo-session-v1', JSON.stringify({email}));
      localStorage.setItem('fcj-account-profile:'+email, JSON.stringify({dataSource}));
      const native=window.fetch;
      window.zernioChecks=0;
      window.zernioStatus={state:'not_configured'};
      window.integrationRequests=[];
      window.frankfurter={enabled:false,baseCurrency:'CNY',enabledAssets:['USD','EUR'],syncFrequency:'hourly',lastStatus:'unverified',lastCheckedAt:null};
      const now='2026-12-14T07:20:00.000Z';
      window.fetch=(uri,init) => {
        const {pathname}=new URL(uri,location.origin);
        if(pathname==='/api/account/session') return Promise.resolve(sessionStorage.getItem('fixture-session-expired')
          ? Response.json({error:'login_required'},{status:401}) : Response.json({email,isSuperAdmin:true}));
        if(pathname==='/api/account/mail-preferences') return Promise.resolve(Response.json({}));
        if(pathname==='/api/account/integrations/zernio/status'){
          if(sessionStorage.getItem('fixture-session-expired')) return Promise.resolve(Response.json({error:'login_required'},{status:401}));
          if(init?.method && init.method!=='GET') throw Error('Unexpected remote write');
          window.zernioChecks++;
          return Promise.resolve(Response.json(window.zernioStatus));
        }
        if(pathname==='/api/account/integrations/frankfurter/test'){
          const input=JSON.parse(init.body);
          window.integrationRequests.push({method:init.method,input});
          return Promise.resolve(Response.json({state:'healthy',checkedAt:now,sampleDate:'2026-12-13',sampleRates:[{quote:'USD',rate:0.14}],message:'测试草稿结果'}));
        }
        if(pathname==='/api/account/integrations/frankfurter'){
          if(init?.method==='PATCH'){
            const input=JSON.parse(init.body);
            window.integrationRequests.push({method:init.method,input});
            const next={...window.frankfurter,...input};
            window.frankfurter={...next,lastStatus:next.enabled?'healthy':'unverified',lastCheckedAt:next.enabled?now:null};
          }
          return Promise.resolve(Response.json(window.frankfurter));
        }
        if(pathname.startsWith('/api/')) return Promise.resolve(Response.json({error:'not_available'},{status:404}));
        return native(uri,init);
      };
    }`,
  });
  const check = async (expression) => {
    for (let n = 0; n < 100; n++) {
      if (await evaluate(expression).catch(() => false)) return;
      await wait(80);
    }
    throw Error('Not observed: ' + expression);
  };
  const navigate = () =>
    call('Page.navigate', {
      url: 'http://localhost:4178/app/settings/connections?category=social',
    });
  const open = async () => {
    const button = '[role=article][aria-label=Zernio] button';
    await check(`!!document.querySelector('${button}')`);
    await evaluate(`document.querySelector('${button}').click()`);
    await check("!!document.querySelector('[role=dialog][data-open]')");
  };
  const testButton =
    "[...document.querySelectorAll('[role=dialog] button')].find(x=>x.textContent==='测试连接')";
  await navigate();
  await open();
  await check('zernioChecks === 1');
  assert.equal(await evaluate("!!document.querySelector('[role=article][aria-label=Zernio] [role=switch]')"), false);
  await check(
    "document.querySelector('[role=dialog]').textContent.includes('尚未在服务器配置 API Key')",
  );
  await evaluate(
    "window.zernioStatus={state:'verified',accountCount:3,connectedCount:2,reconnectCount:1,parkedCount:0}",
  );
  await evaluate(testButton + '.click()');
  await check(
    "document.querySelector('[role=dialog]').textContent.includes('2 个已连接，1 个需重新授权')",
  );
  await check(
    "document.querySelector('[role=article][aria-label=Zernio]').textContent.includes('授权过期')",
  );
  assert.equal(await evaluate('zernioChecks'), 2);
  await evaluate("document.querySelector('[role=dialog] [aria-label=关闭]').click()");
  await check("!document.querySelector('[role=dialog][data-open]')");
  await evaluate("[...document.querySelectorAll('[role=tab]')].find(x=>x.textContent==='工具').click()");
  const selector = '[role=article][aria-label=Frankfurter]';
  const toggle = "document.querySelector('" + selector + " [role=switch]')";
  await check(toggle + "?.getAttribute('aria-checked')==='false'");
  await evaluate(toggle + '.click()');
  await check(toggle + "?.getAttribute('aria-checked')==='true'");
  await evaluate('document.querySelector(' + JSON.stringify(selector + ' button[aria-label="配置 Frankfurter"]') + ').click()');
  await check(testButton + ' && !' + testButton + '.disabled');
  await evaluate(testButton + '.click()');
  await check("document.querySelector('[role=dialog]').textContent.includes('测试草稿结果')");
  assert.deepEqual(await evaluate('window.integrationRequests'), [
    { method: 'PATCH', input: { enabled: true } },
    { method: 'POST', input: { baseCurrency: 'CNY', enabledAssets: ['USD', 'EUR'] } },
  ]);
  await evaluate("[...document.querySelectorAll('[role=dialog] button')].find(x=>x.textContent==='全选').click()");
  await check("!document.querySelector('[role=dialog]').textContent.includes('测试草稿结果') && document.querySelector('[role=dialog]').textContent.includes('待检测')");
  assert.equal(await evaluate('window.integrationRequests.length'), 2);
  await evaluate("[...document.querySelectorAll('[role=dialog] button')].find(x=>x.textContent==='保存配置').click()");
  await check("document.querySelector('[role=dialog]').textContent.includes('配置已保存')");
  await wait(200);
  const closePoint = await evaluate(`(() => {
    const box = document.querySelector('[role=dialog] [aria-label=关闭配置]').getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height * 0.12 };
  })()`);
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...closePoint });
  await wait(160);
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...closePoint });
  await check("!document.querySelector('[role=dialog][data-open]')");
  await evaluate(toggle + '.click()');
  await check(toggle + "?.getAttribute('aria-checked')==='false'");
  assert.deepEqual(await evaluate('window.integrationRequests.at(-1)'), { method: 'PATCH', input: { enabled: false } });
  assert.equal(await evaluate('zernioChecks'), 2);
  await evaluate("sessionStorage.setItem('fixture-mode','sample')");
  await call('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await navigate();
  await open();
  assert.equal(await evaluate(testButton + '.disabled'), true);
  assert.equal(await evaluate('zernioChecks'), 0);
  await evaluate("sessionStorage.removeItem('fixture-mode')");
  await call('Page.navigate', { url: 'http://localhost:4178/app/settings/ai' });
  await check("location.pathname.endsWith('/settings/ai') && [...document.querySelectorAll('span')].filter(x=>x.textContent==='未接入').length >= 6");
  assert.equal(await evaluate("[...document.querySelectorAll('button')].some(x=>x.textContent.trim()==='编辑指令')"), false);
  await navigate();
  await open();
  await check(testButton + ' && !' + testButton + '.disabled');
  await evaluate("sessionStorage.setItem('fixture-session-expired','1'); " + testButton + '.click()');
  await check("location.pathname === '/sign-in' && !!document.querySelector('input[type=password]')");
  // Every document receives a stale demo session. It must never restore server sign-in.
  await navigate();
  await check("location.pathname === '/sign-in' && !!document.querySelector('input[type=password]')");
  console.log('Verified shared Zernio result, Frankfurter toggle/test/save, and separate sample mode.');
} finally {
  ws?.close();
  chrome.kill();
  await wait(250);
  await rm(folder, { recursive: true, force: true }).catch(() => {});
}
