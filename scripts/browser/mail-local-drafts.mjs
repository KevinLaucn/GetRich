import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const withProvider = process.argv.includes('--provider');
const withCheckpoint = process.argv.includes('--checkpoint');
const withChunkFailure = process.argv.includes('--optional-chunk-failure');
const withIndex = process.argv.includes('--draft-index');
const withRecovery = process.argv.includes('--legacy-recovery');
const withCloseRace = process.argv.includes('--draft-close-race');
const pendingFixtureKey = '90000000-0000-4000-8000-000000000004';
const pendingDraftTitle = '这封草稿正在发送';
const folder = await mkdtemp(join(tmpdir(), 'getrich-hmr-chrome-'));
const chrome = spawn(
  process.env.CHROME_BINARY ||
    (process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : 'chromium'),
  [
    '--headless',
    '--no-first-run',
    '--no-proxy-server',
    '--disable-background-networking',
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--user-data-dir=' + folder,
    'about:blank',
  ],
  { stdio: 'ignore' },
);
let ws;
test: try {
  let dev;
  for (let n = 0; n < 200; n++) {
    try {
      dev = (await readFile(join(folder, 'DevToolsActivePort'), 'utf8')).split('\n')[0];
      break;
    } catch {
      await wait(100);
    }
  }
  assert.ok(dev, 'Chromium did not start. Check CHROME_BINARY.');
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
   window.fixtureSendReads = [];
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
     if (req.method !== 'GET') {
       window.mailFixtureWrites.push(path);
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
     const fixture = {
       '/api/account/session':{email,isSuperAdmin:true},
       '/api/mail/accounts':{accounts:[{id:(sessionStorage.getItem('fixture-desktop-server') === 'https://server-a.example.test' ? 'b' : 'a').repeat(64),email:'mailbox@example.test',provider:'google',canWrite:hasProvider || hasCheckpoint},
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
        tx.oncomplete = () => { db.close(); resolve(true); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    })`);
    await call('Page.navigate', { url: new URL('/app/mail', origin).href });
    await click(nav('草稿'));
    await check(`document.body.innerText.includes('有 2 封本机草稿属于未连接的邮箱')`);
    assert.ok(!(await evaluate(`document.body.innerText.includes(${JSON.stringify(title)})`)),
      'old content must not show in the new account draft list');
    await click(byText('恢复旧邮箱草稿'));
    await check(`document.body.innerText.includes(${JSON.stringify(title)}) && document.body.innerText.includes(${JSON.stringify(pendingTitle)})`);
    assert.ok(!(await evaluate(`document.body.innerText.includes(${JSON.stringify(otherTitle)})`)));
    await evaluate(`{
      const original = URL.createObjectURL;
      window.recoveryExports = [];
      URL.createObjectURL = function(blob) {
        if (blob.type === 'application/zip') window.recoveryExports.push(blob);
        return original.call(URL, blob);
      };
    }`);
    const { unzipSync } = await import('fflate');
    for (const [subject, pending] of [[title, false], [pendingTitle, true]]) {
      await click(`[...document.querySelectorAll('button')].find(button => button.getAttribute('aria-label') === ${JSON.stringify('导出草稿：' + subject)})`);
      await check('window.recoveryExports.length >= ' + (pending ? 2 : 1));
      const bytes = await evaluate(`window.recoveryExports.at(-1).arrayBuffer().then(buf=>Array.from(new Uint8Array(buf)))`);
      const zip = unzipSync(Uint8Array.from(bytes));
      const data = JSON.parse(new TextDecoder().decode(zip['draft.json']));
      assert.equal(data.pendingSend, pending);
      assert.equal(data.mailbox, oldMailbox);
      assert.equal(data.draft.composer.draft.editorState, rich);
      assert.equal(data.draft.composer.draft.body, '草稿正文');
      assert.equal(data.draft.remote.id, 'old-provider-id');
      assert.equal(data.draft.composer.retryPayload?.requestKey, pending ? pendingFixtureKey : undefined);
      assert.deepEqual([...zip[data.draft.composer.draft.localAttachments[0].file.archiveFile]], [0, 1, 254, 255]);
    }
    assert.deepEqual(await evaluate('mailFixtureWrites'), [], 'recovery must not submit or upload old drafts');
    assert.deepEqual(await evaluate('fixtureSendReads'), [], 'unknown old intents must not enter the current mailbox reconciliation');
    const verifyStorage = () => evaluate(`new Promise((resolve,reject)=>{
      const open=indexedDB.open('getrich-mail-drafts');
      open.onerror=()=>reject(open.error);
      open.onsuccess=()=>{
        const db=open.result; const tx=db.transaction('drafts','readonly');
        const old=tx.objectStore('drafts').get(${JSON.stringify([owner, oldMailbox, id])});
        const keys=tx.objectStore('drafts').getAllKeys();
        tx.oncomplete=async()=>{db.close();resolve({keys:keys.result,file:Array.from(new Uint8Array(await old.result.composer.draft.localAttachments[0].file.arrayBuffer()))});};
        tx.onerror=()=>reject(tx.error);
      };
    })`);
    const retained = await verifyStorage();
    assert.deepEqual(retained.file, [0, 1, 254, 255]);
    assert.equal(retained.keys.length, 3);
    assert.ok(!retained.keys.some(key => key[1] === newMailbox));
    await call('Page.reload');
    await click(nav('草稿'));
    await check(`document.body.innerText.includes('有 2 封本机草稿属于未连接的邮箱')`);
    assert.deepEqual(await verifyStorage(), retained, 'reload must not duplicate or move records');
    assert.deepEqual(await evaluate('mailFixtureWrites'), []);
    console.log('Passed: v1 local draft recovery with separate provider identity, owner isolation, binary archive, pending send evidence, no new mailbox writes and no duplicates after reload.');
    // Same WebView origin, same owner, different server. A sees its own
    // connected mailbox's draft normally; B cannot enumerate or export it.
    for (const [server, ownsDraft] of [['https://server-a.example.test', true], ['https://server-b.example.test', false]]) {
      await evaluate(`sessionStorage.setItem('fixture-desktop-server',${JSON.stringify(server)})`);
      await call('Page.reload');
      await click(nav('草稿'));
      await check(`document.body.innerText.includes('旧邮箱本机草稿恢复限制')`);
      if (ownsDraft) await check(`document.body.innerText.includes(${JSON.stringify(title)})`);
      else {
        assert.ok(!(await evaluate(`document.body.innerText.includes(${JSON.stringify(title)}) || document.body.innerText.includes(${JSON.stringify(pendingTitle)})`)));
        assert.ok(!(await evaluate(byText('恢复旧邮箱草稿') + ' != null')));
      }
      assert.equal(await evaluate('recoveryIndexScans'), 0, 'desktop must not enumerate ambiguous orphan scopes');
      assert.deepEqual(await verifyStorage(), retained, 'desktop profile changes must not mutate legacy drafts');
      assert.deepEqual(await evaluate('mailFixtureWrites'), []);
    }
    console.log('Passed: same desktop WebView A/B servers, same signed-in owner, no old orphan disclosure/export, original records intact.');
    break test;
  }
  if (withIndex) {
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
        store.put({...row, id:pendingId, composer:{...row.composer, localDraftId:pendingId,
          retryPayload:{requestKey:${JSON.stringify(pendingFixtureKey)}},
          draft:{...row.composer.draft, name:${JSON.stringify(pendingDraftTitle)}, body:'发送检查'} } },
          ${JSON.stringify([owner, account, 'pending-draft'])});
        tx.oncomplete = () => { db.close(); resolve(true); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    })`);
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
    console.log('Passed: v1 retained full text and File; v2 projection isolated owners; rich snapshots serialized once for a typing burst, zero whole-mailbox autosave reads; reopen, long-body search and per-draft pending send fence preserved.');
    break test;
  }
  await call('Page.navigate', { url: new URL('/app/mail', origin).href });
  await check('!!(' + nav('所有邮件') + ')');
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
    '所有邮件',
    '已归档',
    '垃圾邮件',
    '废纸篓',
  ])
    await check('!(' + nav(label) + ').disabled');
  await check('!(' + nav('共享') + ')');
  for (const mode of ['light', 'dark']) {
    await evaluate(`document.documentElement.classList.toggle('dark', ${mode === 'dark'})`);
    for (const label of ['定时发送', '提醒']) {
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
    const otherPage = await fetch('http://127.0.0.1:' + dev + '/json/new?' + encodeURIComponent(new URL('/robots.txt', origin)), { method: 'PUT' }).then((response) => response.json());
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
      await fetch('http://127.0.0.1:' + dev + '/json/close/' + otherPage.id);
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
    await click("document.querySelector('[data-mail-row-key][aria-label$=本地草稿回归]')");
    await click(byText('查看发送状态'));
    await check(`document.body.innerText.includes('原发送未进入发送队列') && !${input}.disabled`);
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
  await check(`(${nav('定时发送')}).disabled && (${nav('提醒')}).disabled && !(${nav('共享')})`);
  console.log(
    withProvider
      ? 'Passed: IndexedDB before provider confirmation; confirmed provider autosave, deduplicated draft row and local fallback on provider failure, no sends.'
      : 'Passed: preserved sidebar, no manual draft button, nonblocking autosave, flush on close, reload, account isolation and narrow screen; no provider writes.',
  );
  }
} finally {
  ws?.close();
  chrome.kill();
  await wait(250);
  await rm(folder, { recursive: true, force: true }).catch(() => {});
}
