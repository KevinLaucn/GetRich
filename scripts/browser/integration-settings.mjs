import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const base = process.env.GETRICH_BROWSER_BASE_URL || 'http://localhost:4178';
const fixtureOrigin = new URL(base);
const fixtureTls = process.env.GETRICH_BROWSER_FIXTURE_TLS_SPKI;
const fixtureLoopback =
  fixtureTls && fixtureOrigin.hostname.endsWith('.example.test')
    ? [
        `--host-resolver-rules=MAP ${fixtureOrigin.hostname} 127.0.0.1`,
        `--ignore-certificate-errors-spki-list=${fixtureTls}`,
        '--no-proxy-server',
      ]
    : [];
const folder = await mkdtemp(join(tmpdir(), 'getrich-integrations-'));
const chrome = spawn(
  process.env.CHROME_BINARY ||
    (process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : 'chromium'),
  [
    '--headless',
    '--no-first-run',
    ...fixtureLoopback,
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
  await call('Network.setBlockedURLs', { urls: ['*://*/api/*'] });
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
      window.frankfurter={apiUrl:'https://api.frankfurter.dev/v2',enabled:false,baseCurrency:'CNY',enabledAssets:['USD','EUR'],syncFrequency:'hourly',lastStatus:'unverified',lastCheckedAt:null};
      window.nylas={configured:false,revision:null,hasApiKey:false,hasWebhookSecret:false,webhookState:'disabled',callbackState:'unknown',callbackUrl:'https://test.example.test/api/integrations/nylas/callback',webhookUrl:'https://test.example.test/webhooks/nylas'};
      window.zernio={configured:false,revision:null,hasApiKey:false};
      const now='2026-12-14T07:20:00.000Z';
      window.fetch=async (uri,init) => {
        const req = uri instanceof Request ? uri : new Request(new URL(uri,location.origin),init);
        const {pathname}=new URL(req.url);
        const method=req.method;
        const readBody=async () => JSON.parse(await req.clone().text());
        if(pathname==='/api/account/session') return Promise.resolve(sessionStorage.getItem('fixture-session-expired')
          ? Response.json({error:'login_required'},{status:401}) : Response.json({email,isSuperAdmin:true}));
        if(pathname==='/api/account/mail-preferences') return Promise.resolve(Response.json({}));
        if(pathname==='/api/integrations/nylas/status') return Promise.resolve(Response.json({
          callbackUrl:window.nylas.callbackUrl, trackingAvailable:false,
          configured:window.nylas.configured ? {name:'Nylas',applicationId:window.nylas.applicationId,region:'us',callback:'missing',accounts:[]} : null
        }));
        if(pathname==='/api/integrations/nylas/mail/accounts') return Promise.resolve(Response.json({accounts:[]}));
        if(pathname==='/api/account/integrations/nylas/configuration'){
          if(method==='PUT'){
            const {applicationId,apiKey}=await readBody();
            if(applicationId!=='fixture-app'||apiKey!=='fixture-nylas-key') throw Error('Wrong Nylas draft');
            window.nylas={...window.nylas,applicationId,region:'us',configured:true,revision:'rev-1',hasApiKey:true,callbackState:'not_registered'};
          }
          return Promise.resolve(Response.json(window.nylas));
        }
        if(pathname==='/api/account/integrations/nylas/test')
          return Promise.resolve(Response.json({state:'verified',callbackState:'not_registered',callbackUrl:window.nylas.callbackUrl}));
        if(pathname==='/api/account/integrations/zernio/configuration'){
          if(method==='PUT'){
            if((await readBody()).apiKey!=='fixture-zernio-key') throw Error('Wrong Zernio draft');
            window.zernio={configured:true,revision:'rev-z1',hasApiKey:true};
            window.zernioStatus={state:'verified',accountCount:3,connectedCount:2,reconnectCount:1,parkedCount:0};
          }
          return Promise.resolve(Response.json(window.zernio));
        }
        if(pathname==='/api/account/integrations/zernio/test'){
          if(sessionStorage.getItem('fixture-session-expired')) return Promise.resolve(Response.json({error:'login_required'},{status:401}));
          return Promise.resolve(Response.json({state:'verified',accountCount:3,connectedCount:2,reconnectCount:1,parkedCount:0}));
        }
        if(pathname==='/api/account/integrations/zernio/status'){
          if(sessionStorage.getItem('fixture-session-expired')) return Promise.resolve(Response.json({error:'login_required'},{status:401}));
          if(method && method!=='GET') throw Error('Unexpected remote write');
          window.zernioChecks++;
          return Promise.resolve(Response.json(window.zernioStatus));
        }
        if(pathname==='/api/account/integrations/frankfurter/test'){
          const input=await readBody();
          window.integrationRequests.push({method:method,input});
          return Promise.resolve(Response.json({state:'healthy',checkedAt:now,sampleDate:'2026-12-13',sampleRates:[{quote:'USD',rate:0.14}],message:'测试草稿结果'}));
        }
        if(pathname==='/api/account/integrations/frankfurter'){
          if(method==='PATCH'){
            const input=await readBody();
            window.integrationRequests.push({method:method,input});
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
    throw Error(
      'Not observed: ' +
        expression +
        ': ' +
        (await evaluate('location.href + document.body.innerText.slice(0,900)')),
    );
  };
  const navigate = () =>
    call('Page.navigate', { url: base + '/app/settings/connections?category=social' });
  const open = async (provider) => {
    const button = `[role=article][aria-label=${provider}] button`;
    await check(`!!document.querySelector('${button}')`);
    await evaluate(`document.querySelector('${button}').click()`);
    await check("!!document.querySelector('[role=dialog][data-open]')");
  };
  const buttonByText = (label) =>
    `[...document.querySelectorAll('[role=dialog] button')].find(x=>x.textContent.trim()===${JSON.stringify(label)})`;
  const testButton = buttonByText('测试连接');
  const saveButton = buttonByText('保存配置');
  const enter = (selector, value) =>
    evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(value)});
    input.dispatchEvent(new Event('input',{bubbles:true}));
  })()`);
  await call('Page.navigate', { url: base + '/app/settings/mail' });
  await check("window.isSecureContext && document.body.textContent.includes('先连接 Nylas')");
  assert.equal(
    await evaluate("!!document.querySelector('button[aria-label=添加邮箱账户]')"),
    false,
  );
  await evaluate(`document.querySelector('a[href*="service=nylas"]').click()`);
  await check("!!document.querySelector('[role=dialog] input[type=password]')");
  await enter('[role=dialog] input[type=text]', 'fixture-app');
  await enter('[role=dialog] input[type=password]', 'fixture-nylas-key');
  await check(testButton + ' && !' + testButton + '.disabled');
  await evaluate(testButton + '.click()');
  await check("document.querySelector('[role=dialog]').textContent.includes('尚未在 Nylas 登记')");
  assert.equal(await evaluate('window.nylas.configured'), false);
  await evaluate(saveButton + '.click()');
  await check("document.querySelector('[role=dialog]').textContent.includes('已保存配置')");
  assert.equal(
    await evaluate("document.querySelector('[role=dialog] input[type=password]').value"),
    '',
  );
  assert.equal(await evaluate("JSON.stringify(localStorage).includes('fixture-nylas-key')"), false);
  await call('Page.navigate', { url: base + '/app/settings/chat' });
  await check(`!!document.querySelector('a[href*="service=zernio"]')`);
  await evaluate(`document.querySelector('a[href*="service=zernio"]').click()`);
  await check("!!document.querySelector('[role=dialog] input[type=password]')");
  await enter('[role=dialog] input[type=password]', 'fixture-zernio-key');
  await evaluate(testButton + '.click()');
  await check("document.querySelector('[role=dialog]').textContent.includes('凭据验证通过')");
  assert.equal(await evaluate('window.zernio.configured'), false);
  await evaluate(saveButton + '.click()');
  await check(
    "document.querySelector('[role=article][aria-label=Zernio]').textContent.includes('授权过期')",
  );
  await evaluate("document.querySelector('[role=dialog] [aria-label=关闭]').click()");
  await check("!document.querySelector('[role=dialog][data-open]')");
  await evaluate(
    "[...document.querySelectorAll('[role=tab]')].find(x=>x.textContent==='工具').click()",
  );
  const selector = '[role=article][aria-label=Frankfurter]';
  const toggle = "document.querySelector('" + selector + " [role=switch]')";
  await check(toggle + "?.getAttribute('aria-checked')==='false'");
  await evaluate(toggle + '.click()');
  await check(toggle + "?.getAttribute('aria-checked')==='true'");
  await evaluate(
    'document.querySelector(' +
      JSON.stringify(selector + ' button[aria-label="配置 Frankfurter"]') +
      ').click()',
  );
  await check(testButton + ' && !' + testButton + '.disabled');
  await evaluate(testButton + '.click()');
  await check("document.querySelector('[role=dialog]').textContent.includes('测试草稿结果')");
  assert.deepEqual(await evaluate('window.integrationRequests'), [
    { method: 'PATCH', input: { enabled: true } },
    {
      method: 'POST',
      input: {
        apiUrl: 'https://api.frankfurter.dev/v2',
        baseCurrency: 'CNY',
        enabledAssets: ['USD', 'EUR'],
      },
    },
  ]);
  await evaluate(
    "[...document.querySelectorAll('[role=dialog] button')].find(x=>x.textContent==='全选').click()",
  );
  await check(
    "!document.querySelector('[role=dialog]').textContent.includes('测试草稿结果') && document.querySelector('[role=dialog]').textContent.includes('待检测')",
  );
  assert.equal(await evaluate('window.integrationRequests.length'), 2);
  await evaluate(
    "[...document.querySelectorAll('[role=dialog] button')].find(x=>x.textContent==='保存配置').click()",
  );
  await check("document.querySelector('[role=dialog]').textContent.includes('配置已保存')");
  await wait(200);
  const closePoint = await evaluate(`(() => {
    const box = document.querySelector('[role=dialog] [aria-label=关闭配置]').getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height * 0.12 };
  })()`);
  await call('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    button: 'left',
    clickCount: 1,
    ...closePoint,
  });
  await wait(160);
  await call('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    button: 'left',
    clickCount: 1,
    ...closePoint,
  });
  await check("!document.querySelector('[role=dialog][data-open]')");
  await evaluate(toggle + '.click()');
  await check(toggle + "?.getAttribute('aria-checked')==='false'");
  assert.deepEqual(await evaluate('window.integrationRequests.at(-1)'), {
    method: 'PATCH',
    input: { enabled: false },
  });
  await evaluate("sessionStorage.setItem('fixture-mode','sample')");
  await call('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await navigate();
  await check("!!document.querySelector('[role=article][aria-label=Zernio]')");
  assert.equal(
    await evaluate("!!document.querySelector('[role=article][aria-label=Zernio] button')"),
    false,
  );
  assert.equal(await evaluate('zernioChecks'), 0);
  await evaluate("sessionStorage.removeItem('fixture-mode')");
  await call('Page.navigate', { url: base + '/app/settings/ai' });
  await check(
    "location.pathname.endsWith('/settings/ai') && [...document.querySelectorAll('span')].filter(x=>x.textContent==='未接入').length >= 6",
  );
  assert.equal(
    await evaluate(
      "[...document.querySelectorAll('button')].some(x=>x.textContent.trim()==='编辑指令')",
    ),
    false,
  );
  await navigate();
  await open('Zernio');
  await check("!!document.querySelector('[role=dialog] input[type=password]')");
  await enter('[role=dialog] input[type=password]', 'fixture-zernio-key');
  await check(testButton + ' && !' + testButton + '.disabled');
  await evaluate(
    "sessionStorage.setItem('fixture-session-expired','1'); " + testButton + '.click()',
  );
  await check(
    "location.pathname === '/sign-in' && !!document.querySelector('input[type=password]')",
  );
  // Every document receives a stale demo session. It must never restore server sign-in.
  await navigate();
  await check(
    "location.pathname === '/sign-in' && !!document.querySelector('input[type=password]')",
  );
  console.log(
    'Verified Nylas and Zernio guides, write-only credential forms, Frankfurter toggle/test/save, and separate sample mode.',
  );
} finally {
  ws?.close();
  chrome.kill();
  await wait(250);
  await rm(folder, { recursive: true, force: true }).catch(() => {});
}
