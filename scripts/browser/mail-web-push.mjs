import { startIsolatedChromium } from './isolated-chromium.mjs';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { generateVAPIDKeys, sendNotification } from 'web-push';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

const useNetwork = process.argv.includes('--network');
// Serve only this worker and synthetic account bindings. Never open a real
// account page, subscribe a real device or depend on preview cookies by default.
const suppliedOrigin = process.env.GETRICH_BROWSER_ORIGIN;
async function workerBytes() {
  if (process.env.GETRICH_PUSH_FIXTURE_DIST) {
    return readFile(join(process.env.GETRICH_PUSH_FIXTURE_DIST, 'mail-push-sw.js'));
  }
  if (!suppliedOrigin) return readFile(new URL('../../app/frontend/public/mail-push-sw.js',import.meta.url));
  const source = new URL('/mail-push-sw.js', suppliedOrigin);
  assert.ok(['localhost','127.0.0.1','[::1]'].includes(source.hostname));
  const response = await fetch(source, {redirect:'error'});
  assert.ok(response.ok && response.headers.get('content-type')?.includes('javascript'));
  return Buffer.from(await response.arrayBuffer());
}
const script = await workerBytes();
const binding = 'a'.repeat(64);
let current = binding;
let checks = 0;
const fixture = createServer((req,res)=>{
  if(req.url==='/mail-push-sw.js') {
    res.writeHead(200,{'Content-Type':'text/javascript','Cache-Control':'no-store'});
    res.end(script);
  } else if(req.method==='HEAD' && req.url==='/api/account/mail-push') {
    checks++;
    if (!current) res.writeHead(401);
    else res.writeHead(200,{'X-GetRich-Push-Binding':current,'X-GetRich-Push-Policy':'enabled mail chat task preview'});
    res.end();
  } else if (req.url?.startsWith('/api/')) {
    res.writeHead(404);res.end();
  } else {
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
    res.end('<!doctype html><title>Push fixture</title>');
  }
});
await new Promise((ok,fail)=>fixture.once('error',fail).listen(0,'127.0.0.1',ok));
const origin = 'http://127.0.0.1:'+fixture.address().port;
let browser;
async function until(fn) {
  for (let i=0;i<100;i++) {
    const value=await fn().catch(() => undefined);
    if (value) return value;
    await wait(80);
  }
  throw new Error('Browser operation did not finish');
}
try {
  browser = await startIsolatedChromium({ prefix: 'getrich-push-chrome-', externalNetwork: useNetwork });
  const ws = browser.socket;
  let serial=0;
  const registrations=new Map();
  const pending=new Map();
  ws.addEventListener('message',({data})=>{
    const message=JSON.parse(data);
    if (message.method==='ServiceWorker.workerRegistrationUpdated') {
      for(const registration of message.params.registrations) {
        if(registration.isDeleted) registrations.delete(registration.registrationId);
        else registrations.set(registration.registrationId,registration);
      }
    }
    if (!message.id || !pending.has(message.id)) return;
    const {resolve,reject}=pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
  });
  const call=(method,params={})=>new Promise((resolve,reject)=>{
    const id=++serial;
    pending.set(id,{resolve,reject});
    ws.send(JSON.stringify({id,method,params}));
  });
  const evaluate=async (expression)=>{
    const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? 'Browser error');
    return r.result.value;
  };
  await call('Page.enable');
  await call('Browser.setPermission',{permission:{name:'notifications'},setting:'granted',origin});
  await call('Page.navigate',{url:origin+'/sign-in'});
  await until(()=>evaluate('Boolean(navigator.serviceWorker)'));
  await call('ServiceWorker.enable');
  await evaluate("navigator.serviceWorker.register('/mail-push-sw.js',{scope:'/app/'}).then(r=>Boolean(r.scope))");
  const registration=await until(async ()=>[...registrations.values()].find(r=>r.scopeURL===origin+'/app/'));
  await until(()=>evaluate("navigator.serviceWorker.getRegistration('/app/').then(r=>r?.active?.state==='activated')"));
  const vapid = useNetwork ? { ...generateVAPIDKeys(), subject:'mailto:hello@chnprints.com' } : null;
  const subscription = useNetwork ? await evaluate(`navigator.serviceWorker.getRegistration('/app/').then(async r=>{
    const key=Uint8Array.from(atob(${JSON.stringify(vapid?.publicKey)}.replace(/-/g,'+').replace(/_/g,'/')), c=>c.charCodeAt(0));
    return (await Promise.race([r.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:key}),
      new Promise((_,reject)=>setTimeout(()=>reject(new Error('Browser push subscription timed out')),15000))])).toJSON();
  })`) : null;
  const fixturePath = origin + '/app/settings/notifications';
  const openFixture = async () => {
    await call('Page.navigate',{url:fixturePath});
    await until(()=>evaluate("location.pathname==='/app/settings/notifications' && navigator.serviceWorker.controller?.state==='activated'"));
  };
  const syntheticPush = payload => call('ServiceWorker.deliverPushMessage',{
    origin,registrationId:registration.registrationId,data:JSON.stringify(payload),
  });
  const committed = 'd'.repeat(32);
  const released = 'e'.repeat(32);
  if (!useNetwork) {
    await openFixture();
    const reserve = (mode,id) => evaluate(`new Promise(resolve => {
      const {port1,port2} = new MessageChannel();
      const timer = setTimeout(()=>resolve(null),2000);
      port1.onmessage=e=>{clearTimeout(timer);port1.close();resolve(e.data)};
      navigator.serviceWorker.controller.postMessage(
        {type:'mail-alert-${mode}',id:'${id}',binding:'${binding}'},[port2]);
    })`);
    assert.equal(await reserve('claim',committed),true);
    assert.equal(await reserve('commit',committed),true);
    assert.equal(await reserve('claim',committed),false);
    assert.equal(await reserve('claim',released),true);
    assert.equal(await reserve('release',released),true);
    const delayed = 'f'.repeat(32);
    assert.equal(await reserve('claim',delayed),true);
    const before = checks;
    await syntheticPush({notificationId:delayed,tag:'changed-while-pending',title:'Private title',binding});
    await until(async()=>checks>before);
    current = 'b'.repeat(64);
    await wait(1600);
    assert.equal(await evaluate("navigator.serviceWorker.ready.then(async r => (await r.getNotifications({tag:'changed-while-pending'})).length)"),0,
      'the subscription changed while the foreground reservation was pending');
    current = binding;
  }
  await call('Page.navigate',{url:'about:blank'});
  await until(()=>evaluate("location.href==='about:blank'"));
  const path='/app/mail?thread=a177aed5-3618-46d7-8ab1-80bf3fe33368';
  const data=JSON.stringify({title:'Web Push fixture',body:'Synthetic event only',tag:'push-browser-test',notificationId:'eb442abaf70c4b1afb9959e0bde3c703',path,binding});
  if (useNetwork) {
    try {
      await sendNotification(subscription,data,{vapidDetails:vapid,TTL:30,timeout:8000});
    } catch (error) {
      throw new Error('Browser push service did not accept synthetic notification (' +
        (error.statusCode ?? error.code ?? 'network error') + ')');
    }
    // Keep all workbench pages closed while the browser's background connection receives it.
    await wait(2500);
  } else {
    await syntheticPush(JSON.parse(data));
    await syntheticPush({...JSON.parse(data),tag:'second-copy'});
    await syntheticPush({...JSON.parse(data),notificationId:committed,tag:'already-shown'});
    await syntheticPush({...JSON.parse(data),notificationId:released,tag:'released'});
  }
  await wait(500);
  await call('Page.navigate',{url:origin+'/sign-in'});
  const found=await until(()=>evaluate(`navigator.serviceWorker?.getRegistration('/app/').then(async r=>
    (await r.getNotifications({tag:'push-browser-test'})).map(n=>({title:n.title,path:n.data.path})).at(0))`));
  assert.deepEqual(found,{title:'Web Push fixture',path});
  assert.equal(await evaluate("navigator.serviceWorker.getRegistration('/app/').then(async r => (await r.getNotifications({tag:'second-copy'})).length)"),0);

  if (!useNetwork) {
    const send = async payload => {
      const before=checks;
      await syntheticPush(payload);
      if (payload.binding) await until(async()=>checks>before);
    };
    const notices = () => evaluate(`navigator.serviceWorker.getRegistration('/app/').then(async r =>
      (await r.getNotifications()).map(n=>({title:n.title,body:n.body,tag:n.tag,path:n.data.path})))`);
    await until(async()=> (await notices()).some(n=>n.tag==='released'));
    assert.equal((await notices()).some(n=>n.tag==='already-shown'),false);
    console.log('Foreground commit suppressed a duplicate push, release allowed delivery.');
    const other='b'.repeat(64);
    const stale={...JSON.parse(data),title:'Other user',tag:'other',binding:other};
    await send(stale);
    await wait(250);
    assert.equal((await notices()).some(n=>n.title==='Other user'),false);
    current=other;
    await send(stale);
    await until(async()=> (await notices()).some(n=>n.title==='Other user'));
    current=null;
    await send({...stale,notificationId:'c'.repeat(32),title:'Private title',tag:'Private tag'});
    await send({kind:'chat',path:'/app/chat?conversation=a:b',title:'Private title',body:'Private body',tag:'Private tag'});
    await until(async()=> (await notices()).some(n=>n.title==='收到新邮件'&&n.path==='/app/mail'));
    await until(async()=> (await notices()).some(n=>n.title==='收到新私信'&&n.path==='/app/chat'));
    assert.equal(JSON.stringify(await notices()).includes('Private'),false);
    current=binding;
    console.log('Reassigned devices, repeated IDs on different bindings, expired sessions and unbound legacy payloads verified.');
  }

  await evaluate("navigator.serviceWorker.getRegistration('/app/').then(async r => (await r.getNotifications()).forEach(n=>n.close()))");
  {
    await openFixture();
    await evaluate(`(() => {
      window.pushReceipts=[];
      navigator.serviceWorker.addEventListener('message',e=>{
        if(e.data?.type==='mail-push-test-result') window.pushReceipts.push(e.data);
      });
      return true;
    })()`);
    for (const suffix of ['1','2']) {
      const testId = '0d63e8c0-d153-40ac-a3c0-43a85d28c7f' + suffix;
      const test = {title:'Web Push test fixture',testId,binding};
      try {
        if (useNetwork) await sendNotification(subscription, JSON.stringify(test),
          {vapidDetails:vapid,TTL:30,timeout:8000});
        else await syntheticPush(test);
      } catch (error) {
        throw new Error('Push service rejected repeated fixture test (' + (error.statusCode ?? 'network error') + ')');
      }
      const receipt = await until(()=>evaluate(`window.pushReceipts.find(r=>r.testId==='${testId}')`));
      assert.equal(receipt.outcome,'displayed');
    }
    console.log('Two repeated tests returned browser display receipts.');
  }
  if (useNetwork) await evaluate("navigator.serviceWorker.getRegistration('/app/').then(async r=>(await r.pushManager.getSubscription())?.unsubscribe())");
  console.log(useNetwork ? 'Chrome received a synthetic notification through the real browser push service.' :
    'Chrome delivered a synthetic push event to the real service worker with no application page open; correct thread URL was retained.');
} finally {
  await browser?.close();
  fixture.closeAllConnections();
  fixture.close();
}
