import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { generateVAPIDKeys, sendNotification } from 'web-push';

const useNetwork = process.argv.includes('--network');
const origin = process.env.GETRICH_BROWSER_ORIGIN ?? 'http://localhost:4178';
const directory = await mkdtemp(join(tmpdir(), 'getrich-push-chrome-'));
const chrome = spawn(process.env.CHROME_BINARY ||
  (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'chromium'),
['--headless','--no-first-run',...(useNetwork ? [] : ['--disable-background-networking']),'--remote-debugging-port=0',
  '--user-data-dir='+directory,'about:blank'], { stdio:'ignore' });
let ws;
async function until(fn) {
  for (let i=0;i<100;i++) {
    const value=await fn().catch(() => undefined);
    if (value) return value;
    await wait(80);
  }
  throw new Error('Browser operation did not finish');
}
try {
  const port=await until(async () => (await readFile(join(directory,'DevToolsActivePort'),'utf8')).split('\n')[0]);
  const [page]=await fetch('http://127.0.0.1:'+port+'/json/list').then(r=>r.json());
  ws=new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve,reject) => { ws.addEventListener('open',resolve,{once:true}); ws.addEventListener('error',reject,{once:true}); });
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
  await call('Page.navigate',{url:'about:blank'});
  await until(()=>evaluate("location.href==='about:blank'"));
  const path='/app/mail?thread=a177aed5-3618-46d7-8ab1-80bf3fe33368';
  const data=JSON.stringify({title:'Web Push fixture',body:'Synthetic event only',tag:'push-browser-test',notificationId:'eb442abaf70c4b1afb9959e0bde3c703',path});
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
    await call('ServiceWorker.deliverPushMessage',{origin,registrationId:registration.registrationId,data});
    await call('ServiceWorker.deliverPushMessage',{origin,registrationId:registration.registrationId,
      data:JSON.stringify({...JSON.parse(data),tag:'second-copy'})});

  }
  await wait(500);
  await call('Page.navigate',{url:origin+'/sign-in'});
  const found=await until(()=>evaluate(`navigator.serviceWorker?.getRegistration('/app/').then(async r=>
    (await r.getNotifications({tag:'push-browser-test'})).map(n=>({title:n.title,path:n.data.path})).at(0))`));
  assert.deepEqual(found,{title:'Web Push fixture',path});
  assert.equal(await evaluate("navigator.serviceWorker.getRegistration('/app/').then(async r => (await r.getNotifications({tag:'second-copy'})).length)"),0);

  await evaluate("navigator.serviceWorker.getRegistration('/app/').then(async r => (await r.getNotifications()).forEach(n=>n.close()))");
  if (useNetwork) {
    const fixturePath = origin + '/app/settings/notifications';
    await call('Fetch.enable',{patterns:[{urlPattern:fixturePath,resourceType:'Document'}]});
    ws.addEventListener('message',({data})=>{
      const event=JSON.parse(data);
      if (event.method!=='Fetch.requestPaused' || event.params.request.url!==fixturePath) return;
      void call('Fetch.fulfillRequest',{requestId:event.params.requestId,responseCode:200,
        responseHeaders:[{name:'Content-Type',value:'text/html; charset=utf-8'}],
        body:Buffer.from('<!doctype html><title>Web Push receipt fixture</title>').toString('base64'),
      });
    });
    await call('Page.navigate',{url:fixturePath});
    await until(()=>evaluate("document.title==='Web Push receipt fixture'"));
    await evaluate(`(() => {
      window.pushReceipts=[];
      navigator.serviceWorker.addEventListener('message',e=>{
        if(e.data?.type==='mail-push-test-result') window.pushReceipts.push(e.data);
      });
      return true;
    })()`);
    for (const suffix of ['1','2']) {
      const testId = '0d63e8c0-d153-40ac-a3c0-43a85d28c7f' + suffix;
      try {
        await sendNotification(subscription, JSON.stringify({title:'Web Push test fixture',testId}),
          {vapidDetails:vapid,TTL:30,timeout:8000});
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
  ws?.close(); chrome.kill();
  await wait(300);
  await rm(directory,{recursive:true,force:true,maxRetries:5});
}
