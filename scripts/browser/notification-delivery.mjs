// Child of the disposable PostgreSQL + Axum test. Both receivers use the built
// application and real HTTP. Only the Windows IPC boundary and focus are simulated.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { startIsolatedChromium } from './isolated-chromium.mjs';
import { navigateDocument } from './document-ready.mjs';

const origin = process.argv[2];
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d{4,5}$/);
const instances = [];

function observe(desktop, email) {
  const log = window.delivery = { claims: 0, shown: 0, failed: 0, native: [], waits: [], errors: [] };
  window.focused = !desktop;
  document.hasFocus = () => window.focused;
  window.switchFocus = active => {
    window.focused = active;
    window.dispatchEvent(new Event(active ? 'focus' : 'blur'));
  };
  localStorage.setItem('fcj-account-profile:' + email, JSON.stringify({ dataSource: 'live' }));
  const send = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith('/notifications/wait')) log.waits.push((await request.clone().json()).surface);
    const response = await send(request);
    if (path.endsWith('/notifications/claim') && (await response.clone().json()).accepted) log.claims++;
    if (!response.ok && (path.includes('/notifications/') || path.endsWith('/mail-preferences'))) {
      log.errors.push([path, response.status]);
    }
    return response;
  };
  if (!desktop) {
    // Keep Chrome's own constructor, permission, and asynchronous result.
    window.Notification = new Proxy(window.Notification, {
      construct(target, args) {
        const banner = Reflect.construct(target, args);
        banner.addEventListener('show', () => { log.shown++; banner.close(); });
        banner.addEventListener('error', () => log.failed++);
        return banner;
      },
    });
    return;
  }
  window.__TAURI_INTERNALS__ = { async invoke(command, args) {
    if (command === 'desktop_bootstrap_state') return {activeServer:location.origin, activeAccount:[location.origin,email]};
    if (command === 'desktop_restore_session') return true;
    if (command === 'desktop_http_request') {
      const req = args.request;
      const url = new URL(req.path, location.origin);
      if (url.origin !== location.origin || args.serverUrl !== location.origin) throw Error('unexpected origin');
      const res = await fetch(url, { method: req.method, headers:req.headers, body:req.body });
      return { status:res.status, headers:Object.fromEntries(res.headers), body:await res.text() };
    }
    if (command === 'desktop_notify_native') { log.native.push(args.payload.path); return true; }
    throw Error('Unsupported fixture command');
  }};
}

async function receiver(desktop) {
  const instance = await startIsolatedChromium({prefix:'getrich-delivery-'});
  instances.push(instance);
  const {socket} = instance;
  let id = 0;
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const seq = ++id;
    const signal = AbortSignal.timeout(15_000);
    signal.addEventListener('abort', () => reject(Error('Timeout in '+method+' #'+seq)), {once:true});
    const receive = ({data}) => {
      const message = JSON.parse(data);
      if (message.id !== seq) return;
      socket.removeEventListener('message', receive);
      if (message.error) reject(Error(message.error.message));
      else resolve(message.result);
    };
    socket.addEventListener('message', receive, {signal});
    socket.send(JSON.stringify({id:seq, method, params}));
  });
  const evaluate = async expression => {
    const result = await call('Runtime.evaluate', {expression, awaitPromise:true, returnByValue:true});
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || 'Evaluation failed');
    return result.result.value;
  };
  await call('Page.enable');
  await call('Browser.setPermission', {permission:{name:'notifications'}, setting:'granted', origin});
  await navigateDocument(call, evaluate, origin + '/sign-in');
  assert.equal(await evaluate('location.origin'),origin);
  const email = 'admin@example.test';
  const status = await evaluate(`fetch('/api/account/login',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({email:'${email}',password:'correct-horse-battery-staple'})}).then(r=>r.status)`);
  assert.equal(status, 200);
  await call('Page.addScriptToEvaluateOnNewDocument', {source:`(${observe})(${desktop},'${email}')`});
  await navigateDocument(call, evaluate, origin + '/app/settings/notifications');
  const until = async expression => {
    for (let i=0; i<120; i++) {
      if (await evaluate(expression)) return;
      await sleep(60);
    }
    throw Error(expression + ' ' + JSON.stringify(await evaluate('({log:delivery,route:location.pathname})')));
  };
  await until(`delivery.waits.at(-1)==='${desktop ? 'windows' : 'foreground'}'`);
  return { until, evaluate, close:instance.close };
}

try {
  const browser = await receiver(false);
  const desktop = await receiver(true);
  console.log('offer mail_new');
  await browser.until('delivery.claims===1 && !!document.querySelector("[data-event=mailReceived]")');
  assert.equal(await desktop.evaluate('delivery.claims'),0);
  await browser.evaluate('switchFocus(false)');
  await browser.until('delivery.waits.at(-1)==="browser"');
  console.log('offer task_reminder');
  await desktop.until('delivery.claims===1 && delivery.native.length===1');
  assert.match(await desktop.evaluate('delivery.native[0]'), /^\/app\/tasks\?task=/);
  await desktop.evaluate('switchFocus(true)');
  await desktop.until('delivery.waits.at(-1)==="foreground"');
  console.log('offer chat_message');
  await desktop.until('delivery.claims===2 && !!document.querySelector("[data-event=chatReceived]")');
  assert.equal(await desktop.evaluate('delivery.native.length'),1);
  await desktop.close();
  console.log('offer mail_new');
  await browser.until('delivery.claims===2 && delivery.shown===1');
  assert.deepEqual(await browser.evaluate('[delivery.failed,delivery.errors]'),[0,[]]);
  console.log('Verified foreground mail, Windows task bridge, foreground chat and actual Chrome Notification.show across two isolated sessions.');
} finally {
  for (const instance of instances) await instance.close();
}
