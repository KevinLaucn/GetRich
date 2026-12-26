import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { startIsolatedChromium } from './isolated-chromium.mjs';
import { navigateDocument, isNavigationContextError } from './document-ready.mjs';

// Real browser cookie/navigation regression, no actual OAuth provider or account.
// Extract the production bridge document and CSP to avoid silently testing other JS.
const source = await readFile(new URL('../../app/backend/crates/getrich-server/src/routes/integration_oauth.rs', import.meta.url), 'utf8');
const template = source.match(/r#"(<!doctype html><html lang="zh-CN".*?<\/html>)"#/s)?.[1];
const policy = source.match(/"(default-src 'none'; script-src 'nonce-\{nonce\}';[^"]+)"/)?.[1];
assert.ok(template && policy, 'production OAuth bridge document and CSP must be present');
const nonce = 'a'.repeat(32);
const document = template.replaceAll('{nonce}', nonce);
const csp = policy.replaceAll('{nonce}', nonce);

let browser;
const events = [];
let app, consent;
const callbackPath = '/api/integrations/etsy/callback';
const fixtureQuery = 'code=synthetic-code&state=synthetic-state';
const stateCookie = 'fcj_oauth_state_fixture=synthetic-digest';
const sessionCookie = 'fcj_session=synthetic-admin';
const server = createServer((req,res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const cookie = req.headers.cookie ?? '';
  const referer = req.headers.referer ?? '';
  const record = (stage) => events.push({stage, cookie, referer, fetchSite:req.headers['sec-fetch-site'], url:url.pathname+url.search});
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Referrer-Policy','no-referrer');
  if (url.origin === app && url.pathname === '/start') {
    res.setHeader('Set-Cookie', [
      `${sessionCookie}; Path=/; HttpOnly; SameSite=Strict; Secure`,
      `${stateCookie}; Path=${callbackPath}; HttpOnly; SameSite=Lax; Max-Age=600; Secure`,
    ]);
    res.end(`<a id="consent" href="${consent}/authorize">Consent</a>`);
  } else if (url.origin === consent && url.pathname === '/authorize') {
    record('provider');
    res.end('<a id="allow" href="/allow">Allow</a>');
  } else if (url.origin === consent && url.pathname === '/allow') {
    record('provider-confirm');
    res.writeHead(302, {Location:`${app}${callbackPath}?${fixtureQuery}`}); res.end();
  } else if (url.origin === app && url.pathname === callbackPath && !url.searchParams.has('finish')) {
    record('callback-cross-site');
    res.writeHead(200, {'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':csp}); res.end(document);
  } else if (url.origin === app && url.pathname === callbackPath && url.searchParams.get('finish') === '1') {
    record('callback-finish');
    res.writeHead(302, {Location:'/settings?oauth=connected','Set-Cookie':`fcj_oauth_state_fixture=; Path=${callbackPath}; HttpOnly; SameSite=Lax; Max-Age=0; Secure`}); res.end();
  } else if (url.origin === app && url.pathname === '/settings') {
    record('settings'); res.end(`<a id="leave" href="${consent}/after">Done</a>`);
  } else if (url.origin === consent && url.pathname === '/after') {
    record('outside'); res.end('Done');
  } else { res.writeHead(404); res.end(); }
});

try {
  await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve));
  const port = server.address().port;
  app = `http://localhost:${port}`;
  consent = `http://127.0.0.1:${port}`;
  browser = await startIsolatedChromium({prefix:'getrich-oauth-cookie-fixture-'});
  const ws = browser.socket;
  let sequence = 0;
  const call = (method,params={}) => new Promise((resolve,reject) => {
    const id=++sequence;
    const timer=setTimeout(()=>{ws.removeEventListener('message',read);reject(Error('CDP timeout: '+method));},5000);
    function read({data}) {
      const message=JSON.parse(data);
      if(message.id!==id)return;
      clearTimeout(timer); ws.removeEventListener('message',read);
      if(message.error)reject(Error(message.error.message)); else resolve(message.result);
    }
    ws.addEventListener('message',read); ws.send(JSON.stringify({id,method,params}));
  });
  const evaluate = async expression => {
    const result=await call('Runtime.evaluate',{expression,returnByValue:true});
    if(result.exceptionDetails)throw Error(result.exceptionDetails.exception?.description??'Evaluation failed');
    return result.result.value;
  };
  async function expectPage(path) {
    const deadline=performance.now()+10000;
    while(performance.now()<deadline){
      try {if(await evaluate(`location.href===${JSON.stringify(path)} && document.readyState==='complete'`))return;}catch(e){if(!isNavigationContextError(e))throw e;}
      await wait(50);
    }
    throw Error('Navigation failed: '+path);
  }
  await call('Page.enable');
  await navigateDocument(call,evaluate,app+'/start');
  await evaluate("document.querySelector('#consent').click()");
  await expectPage(consent+'/authorize');
  await evaluate("document.querySelector('#allow').click()");
  await expectPage(app+'/settings?oauth=connected');
  await evaluate("document.querySelector('#leave').click()");
  await expectPage(consent+'/after');
  assert.deepEqual(events.map(e=>e.stage),['provider','provider-confirm','callback-cross-site','callback-finish','settings','outside']);
  const [provider,confirmed,cross,finish,settings,outside]=events;
  assert.equal(provider.cookie,'');
  assert.equal(confirmed.cookie,'');
  assert.equal(cross.cookie,stateCookie,'Cross-site callback must not send Strict session cookie');
  assert.equal(cross.fetchSite,'cross-site');
  assert.ok(finish.cookie.includes(stateCookie));
  assert.ok(finish.cookie.includes(sessionCookie),'Same-origin bridge replaces document and sends Strict session');
  assert.equal(finish.fetchSite,'same-origin');
  assert.equal(finish.referer,'','Bridge must not send callback URL in referrer');
  assert.equal(finish.url,callbackPath+'?'+fixtureQuery+'&finish=1');
  assert.equal(settings.cookie,sessionCookie,'Transaction cookie must be cleared after finish');
  assert.equal(settings.referer,'');
  assert.equal(settings.url,'/settings?oauth=connected');
  assert.equal(outside.cookie,'');
  assert.equal(outside.referer,'');
  console.log(JSON.stringify(events.map(({stage,fetchSite,cookie,referer})=>({stage,fetchSite,strict:cookie.includes(sessionCookie),lax:cookie.includes(stateCookie),hasReferrer:Boolean(referer)})),null,2));
  console.info('PASS: real Chromium cross-site OAuth cookie bridge (synthetic, loopback only)');
} finally {
  await browser?.close();
  if(server.listening) await new Promise(resolve=>server.close(resolve));
}
