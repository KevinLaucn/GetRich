import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

assert.ok(process.env.GETRICH_PREVIEW_URL, 'Set GETRICH_PREVIEW_URL to an isolated Vite preview.');
const origin = new URL(process.env.GETRICH_PREVIEW_URL);
assert.notEqual(origin.port, '4178', 'Do not run against the live development server.');
assert.ok(['localhost', '127.0.0.1'].includes(origin.hostname), 'Use an isolated loopback preview');
const folder = await mkdtemp(join(tmpdir(), 'getrich-mail-preload-'));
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
  await call('Network.setBlockedURLs', { urls: [new URL('/api/*', origin).href, 'https://*/*'] });
  await call('Emulation.setDeviceMetricsOverride', {
    width: 2300,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await call('Page.addScriptToEvaluateOnNewDocument', { source: `{
    const email='preload-qa@example.test';
    const account='a'.repeat(64);
    const fixtureThread=(n)=>'00000000-0000-4000-8000-00000000000'+n;
    const anchor=1800000000;
    window.mailReads=[];
    window.syntheticOnline=true;
    Object.defineProperty(navigator,'onLine',{get:()=>window.syntheticOnline});
    window.mailSideEffects=[];
    window.idleWork=new Map();
    let idleId=0;
    // Drive idle deterministically without replacing GetRich's scheduling logic.
    window.requestIdleCallback=(work)=>{ idleWork.set(++idleId,work); return idleId; };
    window.cancelIdleCallback=(id)=>{ idleWork.delete(id); };
    window.runIdle=()=>{ const work=[...idleWork.values()]; idleWork.clear(); work.forEach(fn=>fn({timeRemaining:()=>30})); };
    sessionStorage.setItem('fcj-demo-session-v1',JSON.stringify({email}));
    localStorage.setItem('fcj-account-profile:'+email,JSON.stringify({dataSource:'live'}));
    const native=window.fetch;
    window.fetch=async (uri,init)=>{
      const u=new URL(uri instanceof Request?uri.url:uri,location.origin);
      const m=init?.method??(uri instanceof Request?uri.method:'GET');
      if(u.pathname==='/api/account/session') return Response.json({email,isSuperAdmin:false});
      if(u.pathname==='/api/integrations/nylas/status') return Response.json({trackingAvailable:false,callbackUrl:'',configured:{name:'Fixture',applicationId:'fixture',region:'us',accounts:[{email:'first@example.test',provider:'google'}]}});
      if(u.pathname==='/api/account/mail-preferences') return Response.json({
        mailRemoteImagesEnabled:false,mailRemoteImagesMode:'manual',mailOpenTrackingEnabled:false,mailBlockTrackersEnabled:true,
        mailNotificationsEnabled:false,mailNotificationScope:'all',mailNotificationPreview:true,mailNotificationSound:false,
        quietHoursEnabled:false,quietHoursStart:'22:00',quietHoursEnd:'08:00',browserNotificationsEnabled:false,
        mailDefaultSendAccount:'primary',mailDefaultReplyMode:'reply',mailUndoSendSeconds:0,mailAutoArchiveOnSend:false,mailBlockedSenders:[]
      });
      const path='/api/integrations/nylas/mail/';
      if(u.pathname===path+'accounts')
        return Response.json({accounts:[{id:account,email:'first@example.test',provider:'google',canWrite:true}]});
      if(u.pathname===path+'inbox') return Response.json({threads:[1,2,3,4].map(n=>({
        id:fixtureThread(n),subject:'Fixture '+n,unread:true,starred:false,hasAttachments:true,
        snippet:'Archived synthetic thread '+n,timestamp:anchor-n,
        participants:[{name:'Fixture',email:'fixture@example.test'}],count:1,
      })),nextCursor:null,source:'archive'});
      if(u.pathname===path+'total-count') return Response.json({totalCount:4});
      if(u.pathname===path+'unread-count') return Response.json({unreadCount:4});
      if(u.pathname===path+'contact-picture') return Response.json({url:null});
      if(u.pathname===path+'sync-status') return Response.json({enabled:false,state:'idle',syncedCount:0,totalCount:null,lastCompletedAt:null});
      const id=u.searchParams.get('thread');
      const n=Number(id?.at(-1)||1);
      const msg={id:n.toString().repeat(64),sent:false,bodyMissing:false,truncated:false,
        from:[{name:'Synthetic',email:'fixture@example.test'}],replyTo:[],to:[{name:'Me',email:'first@example.test'}],cc:[],
        subject:'Fixture '+n,timestamp:anchor-n,snippet:'Protected preview',inlineIds:[],
        body:'<p>private-fixture-body-'+n+'</p>',files:[],attachments:[],
      };
      if(u.pathname===path+'thread'){
        const item={id:n,kind:u.searchParams.has('cache')?'archive':'foreground',aborted:false};
        mailReads.push(item);
        if(u.searchParams.get('account')!==account || m!=='GET') throw Error('Unscoped read');
        if(item.kind==='archive' && n===2) {
          const signal=init?.signal??uri.signal;
          await new Promise((resolve,reject)=>{
            window.releasePreload=resolve;
            signal.addEventListener('abort',()=>{item.aborted=true; reject(signal.reason);},{once:true});
          });
        }
        if(item.kind==='archive' && n===3)
          return Response.json({error:'mail_cache_miss'},{status:404});
        return Response.json({messages:[n===3?{...msg,body:'',bodyMissing:true}:msg],nextCursor:null,source:'archive'});
      }
      if(u.pathname===path+'message'){
        mailReads.push({id:n,kind:'body'});
        await new Promise(resolve=>{window.releaseBody=resolve;});
        return Response.json({message:msg});
      }
      if(u.pathname===path+'unread'){
        mailSideEffects.push('unread:'+n);
        return Response.json({unread:false});
      }
      if(u.pathname.startsWith(path) && (/image|attachment|raw|send|archive|trash/.test(u.pathname)||m!=='GET'))
        mailSideEffects.push(u.pathname);
      return native(uri,init);
    };
  }` });

  const check = async (expression) => {
    for (let n = 0; n < 75; n++) {
      if (await evaluate(expression).catch(() => false)) return;
      await wait(80);
    }
    throw Error('Not observed: '+expression+'; requests: '+JSON.stringify(await evaluate('window.mailReads'))+
      '; DOM: '+await evaluate('document.body.innerText.slice(-700)'));
  };
  const row = (n) => "document.querySelector('button[data-mail-row-key$=\"" + n + "\"]')";
  const count = (n,kind) => `mailReads.filter(r=>r.id===${n}&&r.kind==='${kind}').length`;
  const over = (n) => evaluate(row(n)+".dispatchEvent(new PointerEvent('pointerover',{bubbles:true,pointerType:'mouse'}))");
  const leave = (n) => evaluate(row(n)+".dispatchEvent(new PointerEvent('pointerout',{bubbles:true,pointerType:'mouse'}))");
  const click = (expr) => evaluate(expr+'.click()');
  const returnToList = async () => {
    await click("document.querySelector('button[aria-label=\"返回列表\"]')");
    await check('!!'+row(1));
  };
  await call('Page.navigate', { url: new URL('/app/mail', origin).href });
  await check('!!'+row(4));

  await over(1);
  await leave(1);
  await wait(300);
  assert.equal(await evaluate('mailReads.length'), 0, 'rapid pass must not start any request');
  await evaluate("syntheticOnline=false; window.dispatchEvent(new Event('offline'));");
  await over(1);
  await wait(250);
  assert.equal(await evaluate('mailReads.length'),0,'no speculative network use when offline');
  await evaluate("syntheticOnline=true; window.dispatchEvent(new Event('online'));");
  await check(count(1,'archive')+'===1');
  await wait(120);
  assert.equal(await evaluate('mailSideEffects.length'),0,'warming must not mark read or fetch image/file');
  await click(row(1));
  await check("!!document.querySelector('.mx-thread-reader')");
  assert.equal(await evaluate(count(1,'foreground')),0,'open must reuse the exact warm cached thread page');
  assert.equal(await evaluate(count(1,'body')),0,'archive already contains the body');
  assert.equal(await evaluate("Object.values(localStorage).some(v=>v.includes('private-fixture-body'))"),false);

  await returnToList();
  await over(2);
  await check(count(2,'archive')+'===1');
  await leave(2);
  await check("mailReads.some(r=>r.id===2&&r.aborted)");
  await click(row(2));
  await check(count(2,'foreground')+'===1');
  await check("!!document.querySelector('.mx-thread-reader')");

  await returnToList();
  await call('Page.bringToFront');
  await evaluate(row(3)+'.focus()');
  assert.equal(await evaluate('document.activeElement==='+row(3)),true,'native keyboard focus reaches this row');
  await check(count(3,'archive')+'===1');
  await wait(100);
  assert.equal(await evaluate(count(3,'body')),0,'archive miss must not hydrate a cold provider body');
  await click(row(3));
  await check(count(3,'foreground')+'===1');
  await check("!!document.querySelector('.mx-thread-reader')");
  if (await evaluate('!window.releaseBody')) {
    await evaluate("Array.from(document.querySelectorAll('.mx-thread-reader button')).find(b=>b.getAttribute('aria-expanded')==='false')?.click()");
  }
  await check(count(3,'body')+'===1');
  await evaluate('releaseBody()');
  await check("!!document.querySelector('.mx-provider-message')?.shadowRoot?.querySelector('p')");
  assert.equal(await evaluate(count(3,'body')),1,'body preparation and rendering must share the fetch');

  await returnToList();
  await check('idleWork.size>0');
  await evaluate('runIdle()');
  await check(count(4,'archive')+'===1');
  assert.equal(await evaluate(count(4,'foreground')),0);
  assert.ok((await evaluate('mailSideEffects')).every(value=>value.startsWith('unread:')));
  console.log('Mail preload: intent dwell, offline resume, warm reuse, leave abort, failed speculative read fallback, body dedup and idle archive-only checks passed.');
} finally {
  ws?.close();
  chrome.kill();
  await new Promise((resolve)=>chrome.once('close',resolve));
  await rm(folder,{recursive:true,force:true});
}
