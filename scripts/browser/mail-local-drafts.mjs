import { startIsolatedChromium } from './isolated-chromium.mjs';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const withProvider = process.argv.includes('--provider');
const withCheckpoint = process.argv.includes('--checkpoint');
const withChunkFailure = process.argv.includes('--optional-chunk-failure');
const withIndex = process.argv.includes('--draft-index');
const withScheduled = process.argv.includes('--scheduled');
const withRecovery = process.argv.includes('--legacy-recovery');
const withCloseRace = process.argv.includes('--draft-close-race');
const withEmergencyReload = process.argv.includes('--emergency-reload');
const pendingFixtureKey = '90000000-0000-4000-8000-000000000004';
const remoteCancelKey = '90000000-0000-4000-8000-000000000005';
const lateReceiptKey = '90000000-0000-4000-8000-000000000007';
const pendingDraftTitle = '这封草稿正在发送';
let browser;
test: try {
  browser = await startIsolatedChromium({ prefix: 'getrich-hmr-chrome-' });
  const ws = browser.socket;
  let id = 0;
  const call = (method, params = {}) =>
    new Promise((ok, fail) => {
      const seq = ++id;
      const read = ({ data }) => {
        const msg = JSON.parse(data);
        if (msg.id !== seq) return;
        clearTimeout(timeout);
        ws.removeEventListener('message', read);
        if (msg.error) fail(msg.error);
        else ok(msg.result);
      };
      const timeout = setTimeout(() => {
        ws.removeEventListener('message', read);
        fail(new Error(`Browser command timed out: ${method} ${params.expression?.slice(0,120) ?? ''}`));
      }, 5000);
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
  assert(['localhost', '127.0.0.1'].includes(origin.hostname) && origin.port !== '4178', 'isolated build fixture required');
  await call('Page.enable');
  await call('Network.enable');
  await call('Network.setBlockedURLs', { urls: ['https://*/*'] });
  await call('Page.addScriptToEvaluateOnNewDocument', {
    source: `{
   const email = sessionStorage.getItem('mail-draft-fixture-owner') || 'draft-owner@example.test';
   sessionStorage.setItem('fcj-demo-session-v1',JSON.stringify({email}));
   localStorage.setItem('fcj-account-profile:'+email,JSON.stringify({dataSource:sessionStorage.getItem('mail-draft-fixture-mode') || 'live'}));
   const hasProvider = ${withProvider};
   const hasCheckpoint = ${withCheckpoint};
   const sendBase = '/api/mail/send';
   const fixtureJobId = '90000000-0000-4000-8000-000000000001';
   const stagedProof = {id:'70000000-0000-4000-8000-000000000001',filename:'proof.txt',
     authGeneration:1,sha256:'a'.repeat(64),byteSize:5,contentType:'text/plain'};
   window.fixtureSendReads = [];
   if (${withScheduled}) {
     window.stagedProof = stagedProof;
     window.fixtureChanges = [];
     window.fixtureScheduled = [1,2,3,6].map(i=>({
       revision:crypto.randomUUID(), jobId:'90000000-0000-4000-8000-00000000000'+i,
       requestKey:({1:${JSON.stringify(pendingFixtureKey)},3:${JSON.stringify(lateReceiptKey)},6:${JSON.stringify(remoteCancelKey)}})[i]||crypto.randomUUID(),
       scheduledAt:new Date(Date.now()+(45+i)*86400000).toISOString(), to:['buyer@example.test'],
       subject:i===1?${JSON.stringify(pendingDraftTitle)}:'远端预约'+i, kind:'new',fileCount:i===1?1:0
     }));
   }
   const providerKey = 'fixture-provider-draft:' + email;
   const originalFetch = window.fetch;
   window.mailFixtureWrites = [];
   if (${withCloseRace}) {
     window.draftWritesStarted = 0;
     const transaction = IDBDatabase.prototype.transaction;
     IDBDatabase.prototype.transaction = function(stores,mode,...rest) {
       if (Array.isArray(stores) && stores.includes('drafts') && mode === 'readwrite') window.draftWritesStarted++;
       return transaction.call(this,stores,mode,...rest);
     };
     window.holdDraftWrites = () => new Promise((resolve,reject) => {
       const req=indexedDB.open('getrich-mail-drafts');
       req.onerror=()=>reject(req.error);
       req.onsuccess=()=>{
         const db=req.result;
         const tx=transaction.call(db,['drafts','draft-index'],'readwrite');
         let held=true;
         window.releaseDraftWrites=()=>{held=false;};
         const keepAlive=()=>{
           if(held) tx.objectStore('drafts').get('fixture-readwrite-lock').onsuccess=keepAlive;
         };
         tx.oncomplete=()=>db.close();
         keepAlive();
         resolve();
       };
     });
   }
   if (${withIndex}) {
     window.draftBatchReads = [];
     window.editorSerializationCount = 0;
     const getAll = IDBObjectStore.prototype.getAll;
     const stringify = JSON.stringify;
     IDBObjectStore.prototype.getAll = function(...args) {
       if (this.name === 'drafts' || this.name === 'draft-index') draftBatchReads.push(this.name);
       return getAll.apply(this,args);
     };
     JSON.stringify = function(value,...args) {
       if (value?.root?.type === 'root') editorSerializationCount++;
       return stringify.call(this,value,...args);
     };
   }
   window.fetch = async (input, options) => {
     const req = input instanceof Request ? input : new Request(input,options);
     const path = new URL(req.url, location.origin).pathname;
     if (!path.startsWith('/api/')) return originalFetch(input, options);
     const drafts = '/api/mail/drafts';
     if (${withScheduled} && req.method==='GET' && path===drafts+'/attachments') {
       return Response.json({attachments:[stagedProof]});
     }
     if (${withScheduled} && path === '/api/mail/scheduled') {
       if(new URL(req.url).searchParams.get('account')!=='a'.repeat(64))return Response.json({error:'forbidden'},{status:403});
       if(req.method==='GET'){
         return Response.json(fixtureScheduled.length<=2?{items:fixtureScheduled}
           :new URL(req.url).searchParams.has('cursor')?{items:fixtureScheduled.slice(2)}
           :{items:fixtureScheduled.slice(0,2),nextCursor:'next'});
       }
       const body=await req.json();
       fixtureChanges.push(body);
       const item=fixtureScheduled.find(row=>row.jobId===body.jobId);
       if(!item||item.revision!==body.revision)return Response.json({error:'mail_send_conflict'},{status:409});
       if(body.action==='reschedule')Object.assign(item,{revision:crypto.randomUUID(),scheduledAt:body.scheduledAt});
       else window.fixtureScheduled=fixtureScheduled.filter(row=>row!==item);
       return Response.json({ok:true});
     }
     const dispatchedJob='90000000-0000-4000-8000-000000000003';
     if (${withScheduled} && req.method==='GET' && path==='/api/mail/send-history') {
       return Response.json({items:window.lateProof?[{jobId:dispatchedJob,state:'sent',submittedAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:01:00Z'}]:[],truncated:false});
     }
     if (${withScheduled} && req.method==='GET' && path.startsWith(sendBase+'/')) {
       window.fixtureSendReads.push(path);
       const item=fixtureScheduled.find(row=>row.requestKey===path.split('/').at(-1));
       if(!item && path.endsWith(${JSON.stringify(lateReceiptKey)})){
         return Response.json(window.lateProof?{jobId:dispatchedJob,state:'sent'}:{jobId:dispatchedJob,state:'unconfirmed',errorCode:'send_unconfirmed'});
       }
       return Response.json(item?{jobId:item.jobId,state:'pending',undoUntil:item.scheduledAt}:{jobId:'90000000-0000-4000-8000-000000000006',state:'cancelled'});
     }
     if (req.method !== 'GET') {
       window.mailFixtureWrites.push(path);
       if (${withRecovery} && path === '/api/mail/disconnect') {
         const body = await req.json();
         if (body.confirmEmail !== 'mailbox@example.test') return Response.json({error:'invalid_input'},{status:400});
         if (sessionStorage.getItem('fixture-disconnect-fail')) return Response.json({error:'provider_unavailable'},{status:502});
         sessionStorage.setItem('fixture-directory-error','1');
         return Response.json({disconnected:true});
       }
       if (hasCheckpoint && path.endsWith('/release')) {
         const { account } = await req.json();
         if (account !== 'a'.repeat(64)) return Response.json({error:'forbidden'},{status:403});
         return Response.json({released:true});
       }
       if (hasCheckpoint && path === drafts + '/save') return Response.json({error:'provider_unavailable'},{status:502});
       if (hasProvider && path === drafts + '/save') {
         const input = await req.json();
         const existing = JSON.parse(sessionStorage.getItem(providerKey) || 'null');
         if (input.content.subject === '断网草稿') return Response.json({ error: 'provider_unavailable' }, { status: 502 });
         if (input.id && (existing?.revision !== input.revision || existing?.id !== input.id)) {
           return Response.json({ error: 'mail_draft_conflict' }, { status: 409 });
         }
         if (existing && !input.id && input.localId === existing.localId) return Response.json(existing);
         const row = { id: 'provider-draft-id', revision: crypto.randomUUID().replaceAll('-', '').repeat(2),
           localId: input.localId, readOnly: false, hasAttachments: false, content: input.content, updatedAt: Math.floor(Date.now() / 1000) };
         sessionStorage.setItem(providerKey, JSON.stringify(row));
         return Response.json(row);
       }
       return Response.json({error:'fixture_write_forbidden'},{status:403});
     }
     if (hasCheckpoint && path === '/api/mail/send-history') {
       const known = sessionStorage.getItem('fixture-late-send-proof');
       const items = known ? [
         { jobId: fixtureJobId, submittedAt: '2026-01-01T00:00:00Z',
           updatedAt: '2026-01-01T00:01:00Z', state: known,
           ...(known === 'sent' ? { sentCopyConfirmedAt: '2026-01-01T00:01:00Z' } : {}) },
         // The normal Sent view has an entry to open History for definite failures,
         // not for unconfirmed sends. This older unrelated item exposes that entry.
         { jobId:'90000000-0000-4000-8000-000000000009', state:'failed',
           submittedAt:'2025-12-01T00:00:00Z', updatedAt:'2025-12-01T00:01:00Z' },
       ] : [];
       return Response.json({items,truncated:false});
     }
     if (hasCheckpoint && path.startsWith(sendBase + '/')) {
       window.fixtureSendReads.push(path);
       const known = sessionStorage.getItem('fixture-late-send-proof');
       return known && (path === sendBase + '/' + fixtureJobId ||
         path === sendBase + '/' + sessionStorage.getItem('fixture-late-send-key'))
         ? Response.json({jobId:fixtureJobId,state:known})
         : Response.json({error:'not_found'},{status:404});
     }
     if (${withIndex} && path.endsWith('/' + ${JSON.stringify(pendingFixtureKey)})) {
       window.fixtureSendReads.push(path);
       return Response.json({jobId:fixtureJobId,state:'pending',undoUntil:new Date(Date.now()+60000).toISOString()});
     }
     if (${withRecovery} && path === '/api/mail/accounts' && sessionStorage.getItem('fixture-directory-error')) {
       return Response.json({error:'storage_error'},{status:500});
     }
     const fixture = {
       '/api/account/session':{email,isSuperAdmin:true},
       '/api/integrations/gmail':{configured:true,enabled:true,syncEnabled:true,pubsubEnabled:false,
         trackingEnabled:false,trackingAvailable:false,clientId:'fixture',hasClientSecret:true,
         callbackUrl:'https://fixture.example.test/api/integrations/gmail/callback',
         pubsubWebhookUrl:'https://fixture.example.test/webhooks/gmail/pubsub',requiredScopes:[]},

       '/api/mail/accounts':{accounts:[{id:(sessionStorage.getItem('fixture-desktop-server') === 'https://server-a.example.test' ? 'b' : 'a').repeat(64),email:'mailbox@example.test',provider:'google',canWrite:hasProvider || hasCheckpoint || ${withEmergencyReload || withScheduled},...(${withRecovery} ? {authStatus:'reauth_required',canDisconnect:true} : {})},
         ...(${withCloseRace} ? [{id:'b'.repeat(64),email:'sender@example.test',provider:'google',canWrite:true},
           {id:'c'.repeat(64),email:'alternate@example.test',provider:'google',canWrite:true}] : [])]},
       [drafts]: { drafts: [JSON.parse(sessionStorage.getItem(providerKey) || 'null')].filter(Boolean), nextCursor: null },
       '/api/mail/inbox':{threads:[],nextCursor:null},
       '/api/mail/unread-count':{unreadCount:0},
       '/api/mail/total-count':{totalCount:0},
     };
     return Promise.resolve(Object.hasOwn(fixture,path) ? Response.json(fixture[path]) :
       Response.json({error:'fixture_not_found'},{status:404}));
   };
   const desktopServer = sessionStorage.getItem('fixture-desktop-server');
   if (${withRecovery} && desktopServer) {
     window.recoveryIndexScans = 0;
     const openCursor = IDBObjectStore.prototype.openCursor;
     IDBObjectStore.prototype.openCursor = function(...args) {
       if (this.name === 'draft-index') window.recoveryIndexScans++;
       return openCursor.apply(this,args);
     };
     window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
       if (command === 'desktop_bootstrap_state') return {activeServer: desktopServer,activeAccount:[desktopServer,email]};
       if (command === 'desktop_restore_session') return true;
       if (command === 'desktop_http_request') {
         if (args.serverUrl !== desktopServer) throw Error('Wrong desktop server');
         const path = new URL(args.request.path, desktopServer);
         const request = new Request(location.origin + path.pathname + path.search, {
           method: args.request.method, body: args.request.body, headers: args.request.headers
         });
         const response = await window.fetch(request);
         return {status:response.status,body:await response.text(),headers:{'content-type':'application/json'}};
       }
       if (command === 'desktop_update_status') return {state:'idle',currentVersion:'0.0.0-fixture'};
       if (command === 'desktop_sync_status') return {phase:'completed',syncedThreads:0};
       return null;
     }};
   }
 }`,
  });
  const check = async (expression) => {
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) {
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
    await check(`(() => { const target = (${expr}); if (!target) return false; target.click(); return true; })()`);
  };
  await call('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const nav = (label) =>
    `[...document.querySelectorAll('nav[aria-label=邮箱导航] button')].find(el=>el.querySelector('.workspace-nav-label')?.textContent===${JSON.stringify(label)})`;
  if (withRecovery) {
    const owner = 'draft-owner@example.test';
    const oldMailbox = 'b'.repeat(64);
    const newMailbox = 'a'.repeat(64);
    const title = '旧邮箱未发送的富文本';
    const pendingTitle = '旧邮箱发送待确认';
    const otherTitle = '其他所有者的草稿';
    const id = 'legacy-recovery-draft';
    const rich = JSON.stringify({ root: { children: [{ type: 'mail-image', src: 'data:image/png;base64,AAEC' }] } });
    const seed = new URL('/__draft_recovery_seed', origin).href;
    const fulfillSeed = ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.method !== 'Fetch.requestPaused') return;
      void call('Fetch.fulfillRequest', {
        requestId: msg.params.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
        body: Buffer.from('<!doctype html><title>Draft recovery seed</title>').toString('base64'),
      });
    };
    ws.addEventListener('message', fulfillSeed);
    await call('Fetch.enable', { patterns: [{ urlPattern: seed }] });
    await call('Page.navigate', { url: seed });
    await check(`document.title === 'Draft recovery seed'`);
    ws.removeEventListener('message', fulfillSeed);
    await call('Fetch.disable');
    await evaluate(`new Promise((resolve, reject) => {
      const open = indexedDB.open('getrich-mail-drafts', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('drafts');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('drafts', 'readwrite');
        const store = tx.objectStore('drafts');
        const row = { id: ${JSON.stringify(id)}, updatedAt: 1700000000000, remote:{id:'old-provider-id',revision:'old'}, composer:{
          kind:'new', accountId:${JSON.stringify(oldMailbox)}, localDraftMailbox:${JSON.stringify(oldMailbox)},
          localDraftId:${JSON.stringify(id)}, remoteDraftVersion:{id:'old-provider-id',revision:'old'},
          draft:{kind:'new',name:${JSON.stringify(title)},to:'buyer@example.test',cc:'',bcc:'',
            body:'草稿正文',files:['proof.bin'],editorState:${JSON.stringify(rich)},
            localAttachments:[{id:'proof',name:'proof.bin',size:4,file:new File([Uint8Array.from([0,1,254,255])],'proof.bin',{type:'application/octet-stream'})}]}
        }};
        store.put(row, ${JSON.stringify([owner, oldMailbox, id])});
        store.put({...row,id:'pending',composer:{...row.composer,localDraftId:'pending',
          retryPayload:{requestKey:${JSON.stringify(pendingFixtureKey)}},draft:{...row.composer.draft,name:${JSON.stringify(pendingTitle)}}}},
          ${JSON.stringify([owner, oldMailbox, 'pending'])});
        store.put({...row,composer:{...row.composer,draft:{...row.composer.draft,name:${JSON.stringify(otherTitle)}}}},
          ${JSON.stringify(['different-owner@example.test', oldMailbox, id])});
        store.put({...row,id:'current-draft', composer:{...row.composer,accountId:${JSON.stringify(newMailbox)},localDraftMailbox:${JSON.stringify(newMailbox)},localDraftId:'current-draft',draft:{...row.composer.draft,name:'当前邮箱草稿'}}},
          ${JSON.stringify([owner,newMailbox,'current-draft'])});
        tx.oncomplete = () => { db.close(); resolve(true); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    })`);
    const verifyStorage = () => evaluate(`new Promise((resolve,reject)=>{
      const open=indexedDB.open('getrich-mail-drafts');
      open.onerror=()=>reject(open.error);
      open.onsuccess=()=>{
        const db=open.result; const tx=db.transaction('drafts','readonly');
        const keys=tx.objectStore('drafts').getAllKeys();
        tx.oncomplete=()=>{db.close();resolve(keys.result);};
        tx.onerror=()=>reject(tx.error);
      };
    })`);
    await evaluate(`sessionStorage.setItem('fixture-directory-error','1')`);
    await call('Page.navigate', { url: new URL('/app/mail', origin).href });
    await check(`document.body.innerText.includes('未能读取邮件')`);
    assert.equal((await verifyStorage()).length, 4, 'failed directory must not delete local drafts');
    await evaluate(`sessionStorage.removeItem('fixture-directory-error')`);
    await call('Page.reload');
    await click(nav('草稿'));
    await check(`document.body.innerText.includes('当前邮箱草稿')`);
    await check(`new Promise((resolve,reject)=>{
      const open=indexedDB.open('getrich-mail-drafts');
      open.onerror=()=>reject(open.error);
      open.onsuccess=()=>{
        const db=open.result;const tx=db.transaction(['drafts','draft-index'],'readonly');
        const keys=tx.objectStore('drafts').getAllKeys(), index=tx.objectStore('draft-index').getAllKeys();
        tx.oncomplete=()=>{db.close();resolve(keys.result.length===2 && index.result.length===2);};
      };
    })`);
    const retained = await verifyStorage();
    assert.deepEqual(retained.sort(), [[owner,newMailbox,'current-draft'], ['different-owner@example.test',oldMailbox,id]].sort(),
      'confirmed absence removes only the disconnected mailbox, not connected reauth-required or other owners');
    assert.ok(!(await evaluate(`document.body.innerText.includes('恢复旧邮箱草稿') || document.body.innerText.includes('属于未连接的邮箱')`)));
    assert.deepEqual(await evaluate('mailFixtureWrites'), [], 'cleanup must not send, upload or delete provider drafts');
    assert.deepEqual(await evaluate('fixtureSendReads'), [], 'old send intent must not enter the current mailbox reconciliation');
    await call('Page.reload');
    await click(nav('草稿'));
    await check(`document.body.innerText.includes('当前邮箱草稿')`);
    assert.deepEqual(await verifyStorage(), retained, 'reload must not recreate or move orphan records');
    console.log('Passed: failed account read retains all, successful directory removes absent local mailbox records and projections, retains reauthorization-required and other owners, no provider writes.');
    await evaluate(`sessionStorage.setItem('fixture-desktop-server','https://server-a.example.test')`);
    await call('Page.reload');
    await click(nav('草稿'));
    await check(`document.body.innerText.includes('草稿')`);
    assert.equal(await evaluate('recoveryIndexScans'), 0, 'desktop must not enumerate ambiguous orphan scopes');
    assert.deepEqual(await verifyStorage(), retained, 'desktop profile changes must not mutate legacy drafts');
    assert.ok(!(await evaluate(`document.body.innerText.includes('当前邮箱草稿') || document.body.innerText.includes('旧邮箱本机草稿恢复限制')`)));
    console.log('Passed: desktop server switch does not expose or erase ambiguous legacy local drafts.');
    await evaluate(`sessionStorage.removeItem('fixture-desktop-server');sessionStorage.setItem('fixture-disconnect-fail','1')`);
    await call('Page.navigate', { url: new URL('/app/settings/mail', origin).href });
    await click(`document.querySelector('[aria-label="邮箱操作：mailbox@example.test"]')`);
    await click(byText('删除邮箱连接','[role=menuitem]'));
    await check(`!!document.querySelector('[aria-label="确认邮箱地址"]')`);
    await evaluate(`(() => {
      const input=document.querySelector('[aria-label="确认邮箱地址"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'mailbox@example.test');
      input.dispatchEvent(new Event('input',{bubbles:true}));
    })()`);
    await click(byText('删除邮箱连接'));
    await check(`document.body.innerText.includes('邮箱服务商暂时不可达')`);
    assert.deepEqual(await verifyStorage(),retained,'failed disconnect must retain its local drafts');
    await evaluate(`sessionStorage.removeItem('fixture-disconnect-fail')`);
    await click(byText('删除邮箱连接'));
    await check(`!document.querySelector('[aria-label="确认邮箱地址"]')`);
    await check(`new Promise((resolve,reject)=>{
      const open=indexedDB.open('getrich-mail-drafts');
      open.onerror=()=>reject(open.error);
      open.onsuccess=()=>{
        const db=open.result;const tx=db.transaction(['drafts','draft-index'],'readonly');
        const keys=tx.objectStore('drafts').getAllKeys(), index=tx.objectStore('draft-index').getAllKeys();
        tx.oncomplete=()=>{db.close();resolve(keys.result.length===1 && index.result.length===1);};
      };
    })`);
    assert.deepEqual(await verifyStorage(),[['different-owner@example.test',oldMailbox,id]],'successful explicit disconnect clears only its own mailbox even if directory refresh fails');
    assert.deepEqual(await evaluate('mailFixtureWrites'),['/api/mail/disconnect','/api/mail/disconnect']);
    console.log('Passed: failed explicit disconnect preserves drafts; confirmed explicit disconnect removes only its own mailbox and index, even with failed directory refresh.');
    // Optional direct, deterministic IndexedDB transaction race probe requires
    // the isolated Vite source server (not a static production bundle).
    if (process.argv.includes('--directory-race')) {
      const races = await evaluate(`(async()=>{
        const { localMailDraftStore, removeUnboundMailDrafts } = await import('/src/features/mail/local-mail-drafts.ts');
        const owner=${JSON.stringify(owner)}, mailbox=${JSON.stringify(newMailbox)};
        const verified=await new Promise((resolve,reject)=>{
          const open=indexedDB.open('getrich-mail-drafts');
          open.onerror=()=>reject(open.error);
          open.onsuccess=()=>{
            const db=open.result,tx=db.transaction('mailbox-directory','readonly');
            const req=tx.objectStore('mailbox-directory').get([location.origin,owner]);
            tx.oncomplete=()=>{db.close();resolve(req.result);};
          };
        });
        const confirmedAt=verified.disconnected[mailbox];
        const staleWriter=localMailDraftStore(owner,mailbox);
        const row={id:'late-write',updatedAt:confirmedAt+20,composer:{
          kind:'new',accountId:mailbox,localDraftMailbox:mailbox,localDraftId:'late-write',
          draft:{kind:'new',name:'Late write',to:'',cc:'',bcc:'',body:'',files:[]}
        }};
        const late=await staleWriter.update(row.id,()=>row);
        await removeUnboundMailDrafts(owner,[mailbox],confirmedAt-1,()=>true);
        const lateAfterStale=await staleWriter.update(row.id,()=>row);
        const newReader=localMailDraftStore(owner,mailbox);
        await removeUnboundMailDrafts(owner,[mailbox],confirmedAt+10,()=>true);
        const reopened=await newReader.update(row.id,()=>row);
        await removeUnboundMailDrafts(owner,[],confirmedAt+5,()=>true);
        const preserved=await newReader.get(row.id);
        return {late:!!late,lateAfterStale:!!lateAfterStale,reopened:!!reopened,preserved:!!preserved};
      })()`);
      assert.deepEqual(races,{late:false,lateAfterStale:false,reopened:true,preserved:true},'old writers and stale directory cannot resurrect disconnected drafts or delete a newly reconnected draft');
      console.log('Passed: concurrent directory records fence late local writes; genuinely newer verified reconnect enables new writes; out-of-order empty directory cannot clear them.');
    }

    break test;
  }
  if (withIndex || withScheduled) {
    const owner = 'draft-owner@example.test';
    const account = 'a'.repeat(64);
    const draftId = 'legacy-local-draft';
    const oldTitle = '从旧版保留的草稿';
    const body = '开头' + '长正文'.repeat(200) + '只在完整正文中的搜索词';
    const seed = new URL('/__draft_index_seed', origin).href;
    const fulfillSeed = ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.method !== 'Fetch.requestPaused') return;
      void call('Fetch.fulfillRequest', {
        requestId: msg.params.requestId, responseCode: 200,
        responseHeaders: [{ name:'Content-Type', value:'text/html' }],
        body: Buffer.from('<!doctype html><title>Draft schema seed</title>').toString('base64'),
      });
    };
    ws.addEventListener('message', fulfillSeed);
    await call('Fetch.enable', { patterns:[{ urlPattern:seed }] });
    await call('Page.navigate', { url:seed });
    await check(`document.title === 'Draft schema seed'`);
    ws.removeEventListener('message', fulfillSeed);
    await call('Fetch.disable');
    await evaluate(`new Promise((resolve, reject) => {
      const storage = indexedDB.open('getrich-mail-drafts', 1);
      storage.onupgradeneeded = () => storage.result.createObjectStore('drafts');
      storage.onerror = () => reject(storage.error);
      storage.onsuccess = () => {
        const db = storage.result;
        const tx = db.transaction('drafts', 'readwrite');
        const store = tx.objectStore('drafts');
        const row = { id: ${JSON.stringify(draftId)}, updatedAt: Date.now(),
          composer: { kind: 'new', accountId: ${JSON.stringify(account)}, localDraftMailbox: ${JSON.stringify(account)},
            localDraftId: ${JSON.stringify(draftId)},
            draft: { kind:'new', name: ${JSON.stringify(oldTitle)}, to:'buyer@example.test', cc:'', bcc:'',
              body: ${JSON.stringify(body)}, files: [], localAttachments: [{id:'proof',name:'proof.txt',size:5,file:new File(['proof'],'proof.txt')}] } } };
        store.put(row, ${JSON.stringify([owner, account, draftId])});
        store.put({...row, composer: {...row.composer, draft: {...row.composer.draft, name:'其他账号的草稿'} } },
          ${JSON.stringify(['different-owner@example.test', account, draftId])});
        const pendingId = 'pending-draft';
        const staged = ${withScheduled} ? {files:['proof.txt'],localAttachments:[{
          ...row.composer.draft.localAttachments[0],staged:{...window.stagedProof,status:'uploaded',progress:100}
        }]} : {};
        store.put({...row, id:pendingId, composer:{...row.composer, localDraftId:pendingId,
          retryPayload:{requestKey:${JSON.stringify(pendingFixtureKey)},...(${withScheduled}?{scheduledAt:new Date(Date.now()+46*86400000).toISOString()}: {})},
          draft:{...row.composer.draft, ...staged, name:${JSON.stringify(pendingDraftTitle)}, body:'发送检查'} } },
          ${JSON.stringify([owner, account, 'pending-draft'])});
        if (${withScheduled}) {
          for (const [id,requestKey,name,days] of [
            ['remote-cancel',${JSON.stringify(remoteCancelKey)},'另一台设备已取消',51],
            ['late-proof',${JSON.stringify(lateReceiptKey)},'等待回执的预约',48],
          ]) {
            store.put({...row,id,composer:{...row.composer,localDraftId:id,
              retryPayload:{requestKey,scheduledAt:new Date(Date.now()+days*86400000).toISOString()},
              draft:{...row.composer.draft,name,localAttachments:[]}}},
              [${JSON.stringify(owner)},${JSON.stringify(account)},id]);
          }
        }
        tx.oncomplete = () => { db.close(); resolve(true); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    })`);
    if (withScheduled) {
      await call('Page.navigate', { url:new URL('/app/mail?tab=scheduled', origin).href });
      const row = i => `document.querySelector('[data-mail-row-key="90000000-0000-4000-8000-00000000000${i}"]')`;
      const popup = 'document.querySelector("[data-slot=dialog-content][data-open]")';
      const visibleAction = label => `[...${popup}.querySelectorAll('button')].find(el=>el.textContent.trim()===${JSON.stringify(label)})`;
      await check(`${row(1)} && ${row(2)} && ${row(3)} && ${row(6)} && !document.body.innerText.includes('等待发送')`);
      await click(nav('草稿'));
      await check(`document.body.innerText.includes('${oldTitle}') && !document.body.innerText.includes('${pendingDraftTitle}')`);
      await click(nav('定时发送'));
      for (const width of [960,640,390]) {
        await call('Emulation.setDeviceMetricsOverride', { width, height: 650, deviceScaleFactor:1, mobile:false });
        await check(`${row(2)} && document.documentElement.scrollWidth<=innerWidth && ${row(2)}.getBoundingClientRect().right<=innerWidth`);
        await click(row(2));
        await check(`${visibleAction('取消并编辑')}?.disabled && ${popup}.innerText.includes('原设备') && ${popup}.scrollWidth <= ${popup}.clientWidth+1`);
        await click(visibleAction('修改发送时间'));
        await check(`${popup}.querySelector('[data-slot=time-picker-panel]') && ${popup}.scrollWidth<=${popup}.clientWidth+1`);
        await evaluate(`[...${popup}.querySelectorAll('[data-type=minute] [role=option]')].find(el=>el.textContent==='${width===640?'17':'41'}').click()`);
        const expectedAt = await evaluate(`${popup}.querySelector('time').dateTime`);
        await click(visibleAction('保存'));
        await check(`!${popup}`);
        assert.equal(await evaluate('fixtureChanges.at(-1).scheduledAt'), expectedAt);
      }
      assert.equal(await evaluate("fixtureChanges.length===3 && fixtureChanges.every(x=>x.action==='reschedule' && Date.parse(x.scheduledAt)>Date.now())"),true);
      assert.deepEqual(await evaluate('fixtureSendReads'), [], 'future reservations must not enter the short undo poller');
      await evaluate(`(() => {
        const get=IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get=function(key) {
          const req=get.call(this,key);
          if(this.name==='drafts' && key.at(-1)==='remote-cancel'){
            this.transaction.abort();
            IDBObjectStore.prototype.get=get;
            window.interruptedDraftRead=true;
          }
          return req;
        };
        window.fixtureScheduled.pop();
        window.dispatchEvent(new Event('visibilitychange'));
      })()`);
      await check(`!${row(6)} && window.interruptedDraftRead && fixtureSendReads.length===1`);
      assert.deepEqual(await evaluate('fixtureSendReads'), ['/api/mail/send/'+remoteCancelKey]);
      await click(nav('草稿'));
      await check(`document.body.innerText.includes('另一台设备已取消') && !document.body.innerText.includes('等待发送')`);
      await click(nav('定时发送'));
      await click(row(3));
      await click(visibleAction('立即发送'));
      await evaluate('fixtureScheduled[2].revision=crypto.randomUUID()');
      await click(visibleAction('确认立即发送'));
      await check(`${popup}?.innerText.includes('预约已变更') && !!${row(3)}`);
      await click(`${popup}.querySelector('[data-slot=dialog-close]')`);
      await check(`!${popup}`);
      await click(row(3));
      await click(visibleAction('立即发送'));
      await click(visibleAction('确认立即发送'));
      await check(`!${row(3)} && !${popup}`);
      await click(nav('草稿'));
      await check(`fixtureSendReads.length===2 && document.body.innerText.includes('等待回执的预约')`);
      await evaluate(`window.lateProof=true;window.dispatchEvent(new Event('visibilitychange'))`);
      await check(`fixtureSendReads.length===3 && !document.body.innerText.includes('等待回执的预约')`);
      assert.deepEqual(await evaluate('fixtureSendReads.slice(1)'), Array(2).fill('/api/mail/send/'+lateReceiptKey));
      await click(nav('定时发送'));
      await click(row(2));
      await click(visibleAction('取消定时发送'));
      await click(visibleAction('确认取消定时发送'));
      await check(`!${row(2)} && !${popup}`);
      await click(row(1));
      await check(`${visibleAction('取消并编辑')}?.disabled===false`);
      await click(visibleAction('取消并编辑'));
      await click(visibleAction('确认取消并编辑'));
      await check(`${popup}?.querySelector("input[placeholder*=主题]")?.value==='${pendingDraftTitle}' && ${popup}.innerText.includes('proof.txt') && ${popup}.innerText.includes('发送检查')`);
      assert.deepEqual(await evaluate('fixtureChanges.slice(3).map(v=>v.action)'), ['sendNow','sendNow','cancel','cancel']);
      assert.equal(await evaluate(`new Promise((resolve,reject)=>{
        const open=indexedDB.open('getrich-mail-drafts');
        open.onerror=()=>reject(open.error);
        open.onsuccess=()=>{
          const db=open.result;
          const request=db.transaction('drafts').objectStore('drafts').get(${JSON.stringify([owner,account,'pending-draft'])});
          request.onsuccess=()=>{
            db.close();
            const saved=request.result?.composer;
            resolve(saved && !saved.retryPayload && saved.draft.localAttachments[0].file.text());
          };
          request.onerror=()=>reject(request.error);
        };
      })`), 'proof');
      assert.deepEqual(await evaluate('mailFixtureWrites'), [], 'no duplicate submission when scheduling, cancelling or editing');
      console.log('Passed: paged scheduled folder, 46-day reservation, narrow layouts, reschedule, conflict, immediate dispatch, cross-device cancellation with IDB retry and local edit with attachment.');
      break test;
    }
    await call('Page.navigate', { url: new URL('/app/mail', origin).href });
    await click(nav('草稿'));
    await check(`document.body.innerText.includes(${JSON.stringify(oldTitle)})`);
    await check(`fixtureSendReads.length >= 1 && document.body.innerText.includes('等待发送')`);
    await click(`document.querySelector('[data-mail-row-key][aria-label$=${pendingDraftTitle}]')`);
    await check(`document.body.innerText.includes('此草稿正在发送，请等待完成或撤销发送')`);
    console.log('Pending draft is blocked only by its own send request.');
    const getLegacy = `(storeName) => new Promise((resolve, reject) => {
      const open = indexedDB.open('getrich-mail-drafts');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db=open.result;
        const request=db.transaction(storeName,'readonly').objectStore(storeName).get(${JSON.stringify([owner, account, draftId])});
        request.onsuccess=() => { db.close(); resolve(request.result); };
        request.onerror=() => { db.close(); reject(request.error); };
      };
    })`;
    const index = await evaluate(`(${getLegacy})('draft-index')`);
    assert.equal(index.subject, oldTitle);
    assert.equal(index.bodyHasMore, true);
    assert.equal(index.attachmentCount, 1);
    assert.ok(index.bodyPreview.length < body.length);
    assert.ok(!('composer' in index), 'projection must not include payload, attachments, or editor state');
    assert.ok(!(await evaluate(`document.body.innerText.includes('其他账号的草稿')`)));
    const search = "document.querySelector('input[aria-label=搜索草稿]')";
    await click("document.querySelector('button[aria-label=搜索草稿]')");
    await check(`!!${search}`);
    await evaluate(`{
      const input = ${search};
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'只在完整正文中的搜索词');
      input.dispatchEvent(new Event('input',{bubbles:true}));
    }`);
    await check(`document.body.innerText.includes(${JSON.stringify(oldTitle)}) &&
      !document.querySelector('[data-mail-row-key][aria-label$=${pendingDraftTitle}]') &&
      !document.body.innerText.includes('没有匹配的草稿')`);
    await click(`document.querySelector('[data-mail-row-key][aria-label$=${oldTitle}]')`);
    const editor = "document.querySelector('.mx-mail-compose-dialog .mx-compose-content')";
    await check(`${editor}?.textContent.includes('只在完整正文中的搜索词')`);
    console.log('Unrelated draft opens while send is pending and includes the full pre-upgrade body.');
    await evaluate(`editorSerializationCount=0; draftBatchReads.length=0; ${editor}.focus();`);
    for (const text of ['你', '好', '，', '保存']) await call('Input.insertText', { text });
    assert.equal(await evaluate('editorSerializationCount'), 0, 'typing must not serialize the Lexical document');
    await check(`editorSerializationCount === 1`);
    await check(`(${getLegacy})('drafts').then(row => row.composer.draft.body.includes('你好，保存') &&
      row.composer.draft.localAttachments[0].file.size === 5 && Boolean(row.composer.draft.editorState))`);
    assert.deepEqual(await evaluate('draftBatchReads'), [], 'autosave must update only the affected draft/projection');
    console.log('One rich serialization at flush; no mailbox-wide reads during edits.');
    await click(`document.querySelector('.mx-mail-compose-dialog button[aria-label="关闭"]')`);
    const previousStart = await evaluate('performance.timeOrigin');
    // The exact draft fence no longer blocks the whole workspace, but an active
    // send still deliberately protects page exit. Accept this fixture-only reload.
    const allowReload = ({ data }) => {
      if (JSON.parse(data).method === 'Page.javascriptDialogOpening') {
        void call('Page.handleJavaScriptDialog', { accept:true });
      }
    };
    ws.addEventListener('message', allowReload);
    await call('Page.reload');
    await check(`performance.timeOrigin !== ${previousStart} && location.search === '?tab=drafts'`);
    ws.removeEventListener('message', allowReload);
    console.log('Reload mounted a new document on Drafts.');
    await click(`document.querySelector('[data-mail-row-key][aria-label$=${oldTitle}]')`);
    await check(`${editor}?.textContent.includes('你好，保存')`);
    assert.deepEqual(await evaluate("draftBatchReads.filter(name => name === 'drafts')"), []);
    assert.deepEqual(await evaluate('mailFixtureWrites'), []);
    console.log('Passed: v1 retained full text and File; v3 additive migration preserves projection and isolates owners; rich snapshots serialized once for a typing burst, zero whole-mailbox autosave reads; reopen, long-body search and per-draft pending send fence preserved.');
    break test;
  }
  await call('Page.navigate', { url: new URL('/app/mail', origin).href });
  await check('!!(' + nav('所有邮件') + ')');
  if (withEmergencyReload) {
    const recipient = "document.querySelector('[data-slot=dialog-content] input[aria-label=收件人]')";
    const email = 'pending-reload@example.test';
    await click(byText('写邮件'));
    await check(`!!${recipient} && !${recipient}.disabled`);
    // Model a real abrupt reload before the debounced IndexedDB commit. Even
    // pagehide-triggered asynchronous writes cannot complete in this window.
    await evaluate(`{
      const tx = IDBDatabase.prototype.transaction;
      window.fixtureEmergencyWritesBlocked = 0;
      IDBDatabase.prototype.transaction = function(stores, mode, ...rest) {
        if (this.name === 'getrich-mail-drafts' && mode === 'readwrite' &&
          (typeof stores === 'string' ? stores === 'drafts' : Array.from(stores).includes('drafts'))) {
          window.fixtureEmergencyWritesBlocked++;
          throw new DOMException('simulated document teardown before IndexedDB commit', 'AbortError');
        }
        return tx.call(this, stores, mode, ...rest);
      };
      ${recipient}.focus();
    }`);
    const oldOrigin = await evaluate('performance.timeOrigin');
    await call('Input.insertText', { text: email });
    assert.equal(await evaluate(`${recipient}.value`), email);
    assert.equal(await evaluate("Object.keys(sessionStorage).filter(k=>k.startsWith('getrich-mail-draft-emergency:')).length"), 0,
      'snapshot must be written by pagehide, never seeded by the test');
    await call('Page.reload');
    await check(`performance.timeOrigin !== ${oldOrigin} && !!(${nav('所有邮件')})`);
    const snapshot = await evaluate(`(() => {
      const key = Object.keys(sessionStorage).find(k=>k.startsWith('getrich-mail-draft-emergency:'));
      return key ? { identity: JSON.parse(key.slice('getrich-mail-draft-emergency:'.length)), record: JSON.parse(sessionStorage.getItem(key)) } : null;
    })()`);
    assert.ok(snapshot, 'authenticated bootstrap must preserve the real pagehide snapshot');
    assert.equal(snapshot.identity[0], origin.origin + '::draft-owner@example.test::live');
    assert.equal(snapshot.identity[3], 'new');
    assert.equal(snapshot.record.draft.pendingRecipients?.to, email);
    assert.equal(snapshot.record.draft.to, '');
    await click(byText('写邮件'));
    await check(`${recipient}?.value === ${JSON.stringify(email)}`);
    await check(`new Promise((resolve,reject)=>{
      const req=indexedDB.open('getrich-mail-drafts');
      req.onerror=()=>reject(req.error);
      req.onsuccess=()=>{
        const db=req.result;
        const rows=db.transaction('drafts').objectStore('drafts').getAll();
        rows.onsuccess=()=>{db.close();resolve(rows.result.length===1 &&
          rows.result[0].id===${JSON.stringify(snapshot.identity[2])} &&
          rows.result[0].composer.draft.pendingRecipients?.to===${JSON.stringify(email)});};
      };
    })`);
    await check("!Object.keys(sessionStorage).some(k=>k.startsWith('getrich-mail-draft-emergency:'))");
    assert.deepEqual(await evaluate('window.mailFixtureWrites'), []);
    console.log('Passed: genuine pagehide/reload preserves pending recipient-only compose, same authenticated draft identity, no committed recipient or provider mutation; IndexedDB adopts exact recovered draft.');
    break test;
  }
  if (withChunkFailure) {
    let blockedSearch;
    ws.addEventListener('message', ({ data }) => {
      const event = JSON.parse(data);
      if (event.method === 'Fetch.requestPaused') blockedSearch = event.params;
    });
    await call('Fetch.enable', {
      patterns: [{ urlPattern: origin.origin + '/assets/GlobalSearch-*.js' }],
    });
    await click("document.querySelector('button[aria-label=搜索],button[aria-label=全局搜索]')");
    for (let i = 0; i < 100 && !blockedSearch; i++) await wait(50);
    assert.ok(blockedSearch, 'test must intercept a real production GlobalSearch import');
    await click(byText('写邮件'));
    const input = "document.querySelector('[data-slot=dialog-content] input[placeholder*=主题]')";
    await check(`!!${input} && !${input}.disabled`);
    await evaluate(`{
      const input = ${input};
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'初稿');
      input.dispatchEvent(new Event('input',{bubbles:true}));
      window.fixtureComposerInput = input;
      window.fixtureDocumentStart = performance.timeOrigin;
    }`);
    await check(`${input}?.value === '初稿'`);
    await call('Fetch.failRequest', { requestId: blockedSearch.requestId, errorReason: 'Failed' });
    await call('Fetch.disable');
    await check("document.body.innerText.includes('未能加载全局搜索')");
    assert.equal(await evaluate(`${input} === window.fixtureComposerInput &&
      performance.timeOrigin === window.fixtureDocumentStart && ${input}.value === '初稿' && !${input}.disabled`), true,
      'optional chunk failure must preserve the exact open composer and not reload');
    assert.deepEqual(await evaluate('mailFixtureWrites'), []);
    console.info('Blocked GlobalSearch chunk showed a localized notification without remounting the active mail composer.');
    break test;
  }
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('nav[aria-label=邮箱导航] .workspace-nav-label')]
    .map(el => el.textContent)`), [
    '收件箱', '收藏', '草稿', '已发送', '定时发送', '提醒',
    '所有邮件', '已归档', '垃圾邮件', '废纸篓',
  ]);
  for (const label of [
    '收件箱',
    '收藏',
    '草稿',
    '已发送',
    '定时发送',
    '所有邮件',
    '已归档',
    '垃圾邮件',
    '废纸篓',
  ])
    await check('!(' + nav(label) + ').disabled');
  await check('!(' + nav('共享') + ')');
  for (const mode of ['light', 'dark']) {
    await evaluate(`document.documentElement.classList.toggle('dark', ${mode === 'dark'})`);
    for (const label of ['提醒']) {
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
    const request = indexedDB.open('getrich-mail-drafts');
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
  if (withCloseRace) {
    const inboxAccount = `document.querySelector('button[aria-label^="邮箱账号："]')`;
    const sender = `document.querySelector('button[aria-label^="发件人："]')`;
    const alternate = `[...document.querySelectorAll('[aria-label="选择发件人"] [role=menuitemradio]')].find(item=>item.textContent.includes('alternate@example.test'))`;
    const writable = `[...document.querySelectorAll('[aria-label="选择邮箱账号"] [role=menuitemradio]')].find(item=>item.textContent.includes('sender@example.test'))`;
    const rows = `new Promise((resolve,reject)=>{
      const req=indexedDB.open('getrich-mail-drafts');
      req.onerror=()=>reject(req.error);
      req.onsuccess=()=>{
        const db=req.result;
        const all=db.transaction('drafts').objectStore('drafts').getAll();
        all.onsuccess=()=>{db.close();resolve(all.result.map(row=>[row.composer.localDraftMailbox,row.composer.accountId,row.composer.draft.name,Boolean(row.temporary)]));};
      };
    })`;
    const hold = () => evaluate(`window.draftWritesBeforeHold=draftWritesStarted; holdDraftWrites();`);
    assert.match(await evaluate(`${inboxAccount}.ariaLabel`), /mailbox@example.test/);
    assert.match(await evaluate(`${sender}.ariaLabel`), /sender@example.test/);
    assert.deepEqual(await evaluate(rows), [['b'.repeat(64),'b'.repeat(64),'初稿',true]]);
    await hold();
    await editSubject('延迟保存时关闭');
    await check('draftWritesStarted > draftWritesBeforeHold');
    await click(close);
    await click(byText('保存草稿'));
    await check(`${input}.closest('fieldset').disabled && ${input}.closest('fieldset').inert`);
    await evaluate('releaseDraftWrites()');
    await check("!document.querySelector('[data-slot=dialog-content][data-open]')");
    assert.deepEqual(await evaluate(rows), [['b'.repeat(64),'b'.repeat(64),'延迟保存时关闭',false]]);
    await click(inboxAccount);
    await click(writable);
    await click(nav('草稿'));
    await click("document.querySelector('[data-mail-row-key][aria-label$=延迟保存时关闭]')");
    await check(`${input}?.value === '延迟保存时关闭'`);
    await click(sender);
    await click(alternate);
    await check(`(${rows}).then(items=>items.length===1&&items[0][1]==='c'.repeat(64))`);
    assert.deepEqual(await evaluate(rows), [['b'.repeat(64),'c'.repeat(64),'延迟保存时关闭',false]]);
    await hold();
    await editSubject('删除前进行中的写入');
    await check('draftWritesStarted > draftWritesBeforeHold');
    await click(`document.querySelector('[data-slot=dialog-content][data-open] button[aria-label="删除草稿"]')`);
    await check(`${input}.closest('fieldset').disabled`);
    await evaluate('releaseDraftWrites()');
    await check("!document.querySelector('[data-slot=dialog-content][data-open]')");
    assert.deepEqual(await evaluate(rows), []);
    assert.deepEqual(await evaluate('window.mailFixtureWrites'), []);
    console.log('Passed: read-only current mailbox uses the initial sender scope; sender edits preserve it; close locks during save; discard waits for autosave and deletes the correct revision.');
    break test;
  }
  await editSubject('本地草稿回归');
  if (withProvider) {
    await check(`document.body.innerText.includes('草稿已同步') &&
      JSON.parse(sessionStorage.getItem('fixture-provider-draft:draft-owner@example.test') || 'null')?.content.subject === '本地草稿回归'`);
  }
  await click(close);
  await click(byText('保存草稿'));
  await check("!document.querySelector('[data-slot=dialog-content][data-open]')");
  await click(nav('草稿'));
  await check(
    "location.search === '?tab=drafts' && document.body.innerText.includes('本地草稿回归')",
  );
  if (withProvider || withCheckpoint) {
    assert.ok((await evaluate('window.mailFixtureWrites')).every((path) => path === '/api/mail/drafts/save'));
  } else assert.deepEqual(await evaluate('window.mailFixtureWrites'), []);
  await call('Page.reload');
  await check(
    "location.search === '?tab=drafts' && document.body.innerText.includes('本地草稿回归')",
  );
  await click("document.querySelector('[data-mail-row-key][aria-label$=本地草稿回归]')");
  await check(
    "document.querySelector('[data-slot=dialog-content] input[placeholder*=主题]')?.value==='本地草稿回归'",
  );
  if (withProvider || withCheckpoint) {
    assert.ok((await evaluate('window.mailFixtureWrites')).every((path) => path === '/api/mail/drafts/save'));
  } else assert.deepEqual(await evaluate('window.mailFixtureWrites'), []);
  if (withProvider) {
    await editSubject('断网草稿');
    await check(`document.body.innerText.includes('已保存到本机，未能同步到邮箱')`);
    await click(close);
    await check(`document.body.innerText.includes('断网草稿')`);
    assert.equal(await evaluate(`document.querySelectorAll('[data-mail-row-key]').length`), 1);
  }
  const mutateDraft = (mutations) => `new Promise((resolve, reject) => {
    const open = indexedDB.open('getrich-mail-drafts');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const transaction = db.transaction(['drafts', 'draft-index'], 'readwrite');
      const cursor = transaction.objectStore('drafts').openCursor();
      cursor.onsuccess = () => {
        const pointer = cursor.result;
        if (!pointer) return;
        const row = pointer.value;
        const writeIndex = (value, key) => transaction.objectStore('draft-index').put({
          id:value.id, updatedAt:value.updatedAt, accountId:value.composer.accountId, temporary:value.temporary,
          thread:value.composer.thread, kind:value.composer.kind, subject:value.composer.draft.name,
          to:value.composer.draft.to, bodyPreview:value.composer.draft.body.slice(0,600), bodyHasMore:value.composer.draft.body.length>600,
          attachmentCount:0, sendIntent:value.composer.retryPayload?.requestKey,
          ...(value.composer.retryPayload ? {intentLookup:key} : {}),
        }, key);
        ${mutations}
        pointer.update(row);
        writeIndex(row, pointer.key);
      };
      transaction.oncomplete = () => { db.close(); resolve(true); };
      transaction.onabort = () => { db.close(); reject(transaction.error); };
    };
  })`;
  if (!withProvider && !withCheckpoint) {
    // A real second Chromium page shares the same IndexedDB database, but
    // does not share the first editor's in-memory state.
    const otherPage = await fetch(browser.devToolsBase + '/json/new?' + encodeURIComponent(new URL('/robots.txt', origin)), { method: 'PUT' }).then((response) => response.json());
    const otherSocket = new WebSocket(otherPage.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      otherSocket.addEventListener('open', resolve, { once: true });
      otherSocket.addEventListener('error', reject, { once: true });
    });
    try {
      const result = await new Promise((resolve) => {
        otherSocket.addEventListener('message', (evt) => resolve(JSON.parse(evt.data)), { once: true });
        otherSocket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {
          expression: mutateDraft("row.updatedAt += 1; row.composer.draft.name = '另一个窗口修改';"),
          awaitPromise: true, returnByValue: true,
        } }));
      });
      assert.equal(result.result?.result?.value, true, JSON.stringify(result));
    } finally {
      otherSocket.close();
      await fetch(browser.devToolsBase + '/json/close/' + otherPage.id);
    }
    await click(`document.querySelector('[data-slot=dialog-content][data-open] button[aria-label="删除草稿"]')`);
    await check(`${input}?.value === '本地草稿回归' && document.body.innerText.includes('未能放弃草稿')`);
    assert.deepEqual(await evaluate(localSubjects), ['另一个窗口修改']);
    await editSubject('旧窗口不应覆盖');
    await check(`document.body.innerText.includes('本机草稿已在别处更改')`);
    assert.deepEqual(await evaluate(localSubjects), ['另一个窗口修改']);
    await click(close);
    await check(`document.body.innerText.includes('本次修改未保存')`);
    await click(close);
  }
  if (withCheckpoint) {
    await click(close);
    await check("!document.querySelector('[data-slot=dialog-content][data-open]')");
    const stamp = Date.now() + '.';
    const request = stamp + '90000000-0000-4000-8000-000000000002';
    const lateRequest = stamp + '90000000-0000-4000-8000-000000000003';
    const checkpoint = (key) => `row.updatedAt += 1; row.composer.retryPayload = { requestKey: ${JSON.stringify(key)} };
      row.composer.sendError = '发送结果待确认。';`;
    await evaluate(mutateDraft(checkpoint(request)));
    await call('Page.reload');
    // Recovery is asynchronous after reload. Wait until the app-owned
    // status-only watcher has adopted the persisted request before testing
    // an explicit check/release from the composer.
    await check(`fixtureSendReads.filter(path=>path==='/api/mail/send/' + ${JSON.stringify(request)}).length >= 2 &&
      document.body.innerText.includes('发送状态待确认')`);
    await click("document.querySelector('[data-mail-row-key][aria-label$=本地草稿回归]')");
    await click(byText('查看发送状态'));
    await check(`fixtureSendReads.filter(path=>path==='/api/mail/send/' + ${JSON.stringify(request)}).length >= 4 && document.body.innerText.includes('未能确认发送结果')`);
    assert.equal((await evaluate('window.mailFixtureWrites')).filter(path=>path.endsWith('/release')).length,0, 'A single manual 404 must not release a pending draft');
    await click(byText('查看发送状态'));
    await check(`document.body.innerText.includes('原邮件未进入发送队列') && !${input}.disabled`);
    const writePaths = await evaluate('window.mailFixtureWrites');
    assert.equal(writePaths.filter((path) => path.endsWith('/release')).length, 1);
    assert.ok(!writePaths.some((path) => path.endsWith('/mail/send')), 'Recovery must not submit a new send');
    await click(close);
    await check("!document.querySelector('[data-slot=dialog-content][data-open]')");
    await evaluate(mutateDraft(checkpoint(lateRequest)));
    await evaluate(mutateDraft(`const other = structuredClone(row);
      other.id = '00000000-0000-4000-8000-000000000001';
      other.composer.localDraftId = other.id;
      other.composer.draft.name = '另一封待确认草稿';
      other.composer.retryPayload.requestKey = ${JSON.stringify(stamp + '90000000-0000-4000-8000-000000000004')};
      const otherKey = [...pointer.key.slice(0, 2), other.id];
      transaction.objectStore('drafts').put(other, otherKey);
      writeIndex(other, otherKey);`));
    await evaluate(`sessionStorage.setItem('fixture-late-send-key',${JSON.stringify(lateRequest)});
      sessionStorage.setItem('fixture-late-send-proof','unconfirmed')`);
    await call('Page.reload');
    await check(`document.body.innerText.includes('本地草稿回归') &&
      document.body.innerText.includes('另一封待确认草稿') && fixtureSendReads.length >= 1`);
    await click(`document.querySelector('[data-mail-folder-send-failure]')`);
    await check(`document.querySelector('[role=dialog]')?.innerText.includes('发送结果待核对')`);
    await evaluate("sessionStorage.setItem('fixture-late-send-proof','sent')");
    await check(`(${localSubjects}).then(names => names.join() === '另一封待确认草稿')`);
    assert.ok(!(await evaluate('window.mailFixtureWrites')).some((path) => path.endsWith('/mail/send')));
    console.log('Passed: 404 checked with durable release, original editable draft returned without POST send, and late positive Outbox evidence cleared exact local checkpoint without touching provider drafts.');
  } else {
  await evaluate(
    "sessionStorage.setItem('mail-draft-fixture-owner','different-owner@example.test')",
  );
  await call('Page.reload');
  const isolatedDrafts = `location.search === '?tab=drafts' &&
    document.querySelector('[aria-label="草稿"]')?.innerText.includes('暂无草稿') &&
    !document.body.innerText.includes('本地草稿回归')`;
  await check(isolatedDrafts);
  assert.deepEqual(await evaluate(localSubjects), [withProvider ? '断网草稿' : '另一个窗口修改']);
  await call('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await check(isolatedDrafts);
  if (withProvider || withCheckpoint) {
    assert.ok((await evaluate('window.mailFixtureWrites')).every((path) => path === '/api/mail/drafts/save'));
  } else assert.deepEqual(await evaluate('window.mailFixtureWrites'), []);
  await call('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await evaluate("sessionStorage.setItem('mail-draft-fixture-mode','example')");
  await call('Page.navigate', { url: new URL('/app/mail', origin).href });
  await check(`!(${nav('定时发送')}).disabled && (${nav('提醒')}).disabled && !(${nav('共享')})`);
  console.log(
    withProvider
      ? 'Passed: IndexedDB before provider confirmation; confirmed provider autosave, deduplicated draft row and local fallback on provider failure, no sends.'
      : 'Passed: preserved sidebar, no manual draft button, nonblocking autosave, flush on close, reload, account isolation and narrow screen; no provider writes.',
  );
  }
} finally {
  await browser?.close();
}
