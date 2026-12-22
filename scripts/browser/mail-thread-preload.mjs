import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

assert.ok(process.env.GETRICH_PREVIEW_URL, 'Set GETRICH_PREVIEW_URL to an isolated Vite preview.');
const origin = new URL(process.env.GETRICH_PREVIEW_URL);
const cursorOnly = process.argv.includes('--cursor-expiry-only');
const searchPerfOnly = process.argv.includes('--list-search-large');
const deepOnly = process.argv.includes('--deep-list-only') || cursorOnly || searchPerfOnly;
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
scenarios: try {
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
    window.listReads=[];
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
      if(u.pathname===path+'inbox') {
        const view=u.searchParams.get('view')??'inbox';
        if (${deepOnly}) {
          const cursor = u.searchParams.get('cursor');
          if (view === 'inbox') listReads.push(cursor);
          if (${cursorOnly} && cursor === '1' && !window.expiryInjected) {
            window.expiryInjected = true;
            return Response.json({error:'mail_cursor_expired'}, {status:409});
          }
          const page = cursor?.startsWith('shift-') ? Number(cursor.slice(6)) : Number(cursor ?? 0);
          const batchSize = ${searchPerfOnly} ? 250 : 25;
          const threads = Array.from({ length: batchSize }, (_, i) => {
            const n = page * batchSize + i + 1;
            return {
              id: '00000000-0000-4000-8000-' + String(n).padStart(12, '0'),
              subject: page === 0 && i === 0 && window.auditRev ? 'Fresh head ' + window.auditRev : (page === 1 && i === 0 && window.auditTail ? 'Updated tail' : 'Mailbox row ' + n),
              unread: false, starred: false, hasAttachments: false,
              snippet: 'Synthetic summary', timestamp: anchor - n,
              participants: [{ name: 'Fixture', email: 'fixture@example.test' }], count: 1,
            };
          });
          const nextCursor = page >= (${searchPerfOnly} ? 9 : 11) ? null : (window.auditRev === 2 ? 'shift-' : '') + (page + 1);
          return Response.json({ threads, nextCursor, source: 'archive' });
        }
        listReads.push(view);
        if(view==='inbox'&&!window.inboxReleased) await new Promise(resolve=>{
          window.releaseInbox=()=>{window.inboxReleased=true;resolve();};
        });
        return Response.json({threads:[1,2,3,4].map(n=>({
        id:fixtureThread(n),subject:'Fixture '+n,unread:true,starred:false,hasAttachments:true,
        snippet:'Archived synthetic thread '+n,timestamp:anchor-n,
        participants:[{name:'Fixture',email:'fixture@example.test'}],count:1,
      })),nextCursor:null,source:'archive'});
      }
      if(u.pathname===path+'send-history') return Response.json({items:[],truncated:false});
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
  if (deepOnly) {
    const more = "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='加载更多'&&!b.disabled)";
    const refresh = "document.querySelector('.mx-toolbar button[aria-label^=刷新]')";
    await check('!!document.querySelector("[data-mail-row-key]")');
    if (searchPerfOnly) {
      for (let i = 1; i <= 9; i++) {
        await check('!!(' + more + ')');
        await click('(' + more + ')');
        await check('listReads.includes("' + i + '")');
      }
      await check('!(' + more + ')');
      const rows = await evaluate('document.querySelectorAll("[data-mail-row-key]").length');
      assert.ok(rows < 75, '2500 loaded rows may only mount the viewport window');
      const input = "document.querySelector('input[aria-label=搜索已加载邮件]')";
      await check('!!'+input);
      const stats = await evaluate(`(async () => {
        const original = Intl.DateTimeFormat.prototype.formatToParts;
        let dateCalls = 0;
        Intl.DateTimeFormat.prototype.formatToParts = function(...args) {
          dateCalls++;
          return original.apply(this, args);
        };
        try {
          const result = [];
          const target = ${input};
          const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
          for (const [term, expected] of [['Fixture','Mailbox row'],['not found','没有匹配项'],['','Mailbox row']]) {
            dateCalls = 0;
            const start = performance.now();
            set.call(target, term);
            target.dispatchEvent(new Event('input',{bubbles:true}));
            await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
            const firstFrame = Math.round(performance.now()-start);
            while ((document.querySelector('.mx-message-list[aria-busy=true]') || !document.body.innerText.includes(expected))
              && performance.now()-start<3000) await new Promise(r=>requestAnimationFrame(r));
            if (!document.body.innerText.includes(expected)) throw Error('Filtered list did not settle');
            result.push({term,firstFrame,settled:Math.round(performance.now()-start),dateCalls});
          }
          return result;
        } finally {
          Intl.DateTimeFormat.prototype.formatToParts = original;
        }
      })()`);
      assert.ok(stats[0].dateCalls < 1000 && stats[2].dateCalls < 1000, JSON.stringify(stats));
      console.log('2500 loaded mail rows: ' + JSON.stringify({ mounted:rows, stats }));
      break scenarios;
    }
    if (cursorOnly) {
      await check('!!(' + more + ')');
      await click('(' + more + ')');
      await check('listReads.length>=3 && !!document.querySelector("[data-mail-row-key]")');
      await wait(400);
      assert.deepEqual(await evaluate('listReads.slice()'), [null, '1', null], 'expired page reloads the head once without retrying the obsolete cursor');
      console.log('Expired cursor recovered with exactly one authoritative head request.');
      break scenarios;
    }
    const firstRead = () => evaluate('listReads.slice()');
    const reconnect = async (revision) => {
      await evaluate('window.auditRev=' + revision + '; window.syntheticOnline=false; window.dispatchEvent(new Event("offline"));');
      await evaluate('window.syntheticOnline=true; window.dispatchEvent(new Event("online"));');
    };
    for (let i = 1; i < 12; i++) {
      await check('!!(' + more + ')');
      await click('(' + more + ')');
      await check('listReads.includes("' + i + '")');
    }
    await check('!(' + more + ')');
    assert.equal(await evaluate('listReads.length'), 12);

    await reconnect(1);
    await check("document.querySelector('.mx-row')?.textContent.includes('Fresh head 1')");
    assert.equal(await evaluate('listReads.length'), 13, 'passive refresh only reads the head');
    assert.equal(await evaluate('!!(' + more + ')'), false, 'unchanged boundary preserves cached pages');

    await check('!!' + refresh);
    await evaluate('window.auditTail=true; ' + refresh + '.click()');
    await check('listReads.length===25');
    assert.deepEqual((await firstRead()).slice(13), [null, ...Array.from({length:11},(_,i)=>String(i+1))]);
    await evaluate("document.querySelector('.mx-message-list').scrollTop = 25*38;");
    await check("[...document.querySelectorAll('[data-mail-row-key]')].some(e=>e.textContent.includes('Updated tail'))");
    await evaluate("document.querySelector('.mx-message-list').scrollTop = 0;");

    await reconnect(2);
    await check("document.querySelector('.mx-row')?.textContent.includes('Fresh head 2')");
    await check('!!(' + more + ')');
    await click('(' + more + ')');
    await check('listReads.includes("shift-1")');
    assert.deepEqual(await evaluate('listReads.slice(25)'), [null, 'shift-1']);
    console.log('Mail deep list: passive refresh reads only the head, manual refresh repairs loaded tail, and changed boundaries use the new cursor.');
    break scenarios;
  }
  await check('typeof window.releaseInbox==="function"');
  // Two animation frames exercise the foreground request without waiting for any speculative traffic.
  await evaluate("new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))");
  assert.deepEqual(await evaluate('listReads'), ['inbox'], 'only the selected view may start before inbox paints');
  await evaluate('releaseInbox()');
  await check('!!'+row(4));

  await call('Page.bringToFront');
  await over(1);
  await evaluate(row(3)+'.focus()');
  await wait(1800);
  await evaluate('runIdle()');
  await wait(100);
  assert.deepEqual(await evaluate('mailReads'), [], 'hover, focus and idle on the list do not read any thread or body');
  assert.deepEqual(await evaluate('listReads'), ['inbox'], 'idle warming must not issue requests for unselected folders');
  assert.deepEqual(await evaluate('mailSideEffects'), [], 'the list performs no message-level actions');
  await leave(1);

  await click(row(1));
  await check("!!document.querySelector('.mx-thread-reader')");
  assert.equal(await evaluate(count(1,'foreground')),1,'opening starts the thread request');
  assert.equal(await evaluate(count(1,'body')),0,'the opened archive page already has the body');
  assert.equal(await evaluate("Object.values(localStorage).some(v=>v.includes('private-fixture-body'))"),false);

  await returnToList();
  await click(row(1));
  await check("!!document.querySelector('.mx-thread-reader')");
  assert.equal(await evaluate(count(1,'foreground')),1,'reopening reuses the session cache');

  await returnToList();
  await click(row(3));
  await check(count(3,'foreground')+'===1');
  await check("!!document.querySelector('.mx-thread-reader')");
  if (await evaluate('!window.releaseBody')) {
    await evaluate("Array.from(document.querySelectorAll('.mx-thread-reader button')).find(b=>b.getAttribute('aria-expanded')==='false')?.click()");
  }
  await check(count(3,'body')+'===1');
  await evaluate('releaseBody()');
  await check("!!document.querySelector('.mx-provider-message')?.shadowRoot?.querySelector('p')");
  assert.equal(await evaluate(count(3,'body')),1,'body preparation and rendering share a single fetch');
  assert.equal(await evaluate("mailReads.some(r=>r.kind==='archive')"),false);
  assert.ok((await evaluate('mailSideEffects')).every(value=>value.startsWith('unread:')));
  await returnToList();
  await call('Page.reload');
  await check('typeof window.releaseInbox==="function"');
  await check('!!'+row(4));
  assert.deepEqual(await evaluate('listReads'), ['inbox'], 'disk rows paint while the one authoritative GET is in flight');
  assert.deepEqual(await evaluate('mailReads'), [], 'restoring a disk list never requests message detail');
  await evaluate('releaseInbox()');
  console.log('Mail read priority: inbox before other views, zero list-only thread/body reads, selected body dedup and warm reopening passed.');
} finally {
  ws?.close();
  chrome.kill();
  await new Promise((resolve)=>chrome.once('close',resolve));
  await rm(folder,{recursive:true,force:true});
}
