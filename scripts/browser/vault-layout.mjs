import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { createServer } from 'vite';
import { startIsolatedChromium } from './isolated-chromium.mjs';
import { assertCenteredContent } from './workspace-content-layout.mjs';

const root = fileURLToPath(new URL('../../app/frontend/', import.meta.url));
const directory = await mkdtemp(join(tmpdir(), 'getrich-vault-layout-'));
const fixtureName = `vault-layout-fixture-${randomUUID()}.tsx`;
const fixturePath = join(root, fixtureName);
let server, browser;
const calls = [];
const desktopIcons = process.argv.includes('--desktop-icons');
try {
  // A synthetic local HTTPS origin is necessary to exercise the real icon transport.
  // Pin only this disposable test certificate in the isolated Chromium profile.
  const key = join(directory, 'key.pem'), cert = join(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=vault-fixture.example.test',
    '-addext', 'subjectAltName=DNS:vault-fixture.example.test'], { stdio: 'ignore' });
  const pub = execFileSync('openssl', ['x509', '-in', cert, '-pubkey', '-noout']);
  const spki = execFileSync('openssl', ['pkey', '-pubin', '-outform', 'DER'], { input: pub });
  const pin = createHash('sha256').update(spki).digest('base64');

  await writeFile(fixturePath, `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { NativeVaultPage } from '@/features/vault/NativeVaultPage';
    import { stageVaultHandoff } from '@/services/integrations/vaultwarden-session';
    import { VaultwardenOwnerContext } from '@/services/integrations/vaultwarden-capability';
    import '@/styles/index.css';
    const variant=new URLSearchParams(location.search).get('variant');
    if(variant==='offline')Object.defineProperty(navigator,'onLine',{value:false,configurable:true});
    const fixtureOwner='fixture::'+(variant==='owner'?'second':'owner')+'@example.test';
    const origin=(variant==='service'?'https://other.example.test':location.origin)+'/vault';
    const encoder=new TextEncoder();
    // Only the SDK boundary is substituted. The actual IDB store, image
    // normalization, request batching and lock lifecycle run in this page.
    const key=crypto.subtle.importKey('raw',new Uint8Array([${[...randomBytes(32)]}]),'AES-GCM',false,['encrypt','decrypt']);
    const scope=crypto.subtle.digest('SHA-256',encoder.encode([fixtureOwner,origin,variant==='vault'?'b':'a'].join('|')))
      .then(bytes=>Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join(''));
    async function open(sealed:string){
      const bytes=Uint8Array.from(atob(sealed),s=>s.charCodeAt(0));
      const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes.slice(0,12),additionalData:encoder.encode(await scope)},await key,bytes.slice(12));
      return JSON.parse(new TextDecoder().decode(plain));
    }
    window.fixtureSnapshot=async()=>{
      const id=await scope;
      const row=await new Promise((resolve,reject)=>{
        const request=indexedDB.open('getrich-vault-icons');
        request.onupgradeneeded=()=>request.transaction.abort();
        request.onerror=()=>reject(request.error);
        request.onsuccess=()=>{
          const db=request.result;
          const read=db.transaction('snapshots').objectStore('snapshots').get(id);
          read.onsuccess=()=>resolve(read.result);
          read.onerror=()=>reject(read.error);
          db.close();
        }
      });
      if(!row)return null;
      return {keys:Object.keys(row).sort(),wire:JSON.stringify(row),items:await open(row.sealed)};
    };
    const create=URL.createObjectURL.bind(URL),revoke=URL.revokeObjectURL.bind(URL);
    window.activeIcons=new Set();
    URL.createObjectURL=blob=>{const url=create(blob);if(blob.type.startsWith('image/'))window.activeIcons.add(url);return url};
    URL.revokeObjectURL=url=>{window.activeIcons.delete(url);revoke(url)};
    const item=(id:string,name:string,uri:string,restricted=false)=>({id,name,type:1,reprompt:0,
      username:restricted?undefined:'fixture',uri,uris:[{uri}],favorite:false,hasTotp:false,
      restricted,copyFields:restricted?[]:['username'],canEdit:!restricted,canTrash:!restricted});
    const dataset={items:[
      item('one','Unknown site','https://unknown.example.test/login?token=not-on-wire'),
      item('two','Facebook','https://business.facebook.com/list?name=not-on-wire'),
      item('three','Missing icon','https://missing.example.test'),
      item('four','Restricted','https://private.example.test',true),
    ],folders:[],failures:0};
    const edgeCases={items:[
      item('redirect','Redirect','https://redirect.example.test'),
      item('mime','Wrong MIME','https://mime.example.test'),
      item('noUri','Facebook',''),
      {...item('reprompt','Reprompt','https://prompt.example.test'),reprompt:1},
      item('fallback','Google','https://accounts.google.com'),
      item('bad','Invalid image','https://broken.example.test'),
    ],folders:[],failures:0};
    window.fixtureReady=variant||'default';
    const client={bindLifecycle(){return this;},checkLifecycle(){return window.checkAccess?.() ?? Promise.resolve();},
      close(){},async rpc(kind:string,arg:unknown){
        if(kind==='iconScope'){
          if(arg!==fixtureOwner)throw Error('wrong fixture owner');
          return scope;
        }
        if(kind==='iconSeal'){
          const iv=crypto.getRandomValues(new Uint8Array(12));
          const sealed=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode(await scope)},await key,encoder.encode(JSON.stringify(arg)));
          return btoa(String.fromCharCode(...iv,...new Uint8Array(sealed)));
        }
        if(kind==='iconOpen')return open(arg);
        if(kind!=='list')throw Error(kind);
        if(window.edgeCases)return edgeCases;
        const size=Number(window.fixtureSize);
        if(!size)return Promise.resolve(dataset);
        return Promise.resolve({items:Array.from({length:size},(_,i)=>
          item('entry'+i,'Entry '+i,'https://site'+i+'.example.test/login')),folders:[],failures:0});
      }};
    window.connectIconStore=async()=>{
      const {VaultIconStore}=await import('@/features/vault/vault-icon-store');
      return VaultIconStore.connect(client as never,fixtureOwner,()=>{});
    };
    stageVaultHandoff(fixtureOwner,origin,client as never);
    createRoot(document.getElementById('root')!).render(
      <VaultwardenOwnerContext.Provider value={fixtureOwner}>
        <div className="flex h-dvh min-h-0"><NativeVaultPage origin={origin}/></div>
      </VaultwardenOwnerContext.Provider>);
  `, { flag: 'wx' });
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGMQK7pAEmIY1TCqYfhqAAAn4lgQB74nGgAAAABJRU5ErkJggg==', 'base64');
  server = await createServer({
    root, configFile: join(root, 'vite.config.js'),
    // The full browser gate keeps its own Vite server alive during this test.
    // Sharing optimized modules can load a second React in that server.
    cacheDir: join(directory, 'vite-cache'),
    // The SDK is discovered through the worker after the first navigation.
    // Optimize both entries up front so subsequent pages keep one React graph.
    optimizeDeps: {
      include: ['@bitwarden/sdk-internal', '@bitwarden/sdk-internal/bitwarden_wasm_internal_bg.js'],
    },
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false,
      https: { key: await readFile(key), cert: await readFile(cert) } },
    plugins: [{
      name: 'vault-layout-fixture',
      configureServer(vite) {
        vite.middlewares.use((req, res, next) => {
          if (req.url?.split('?')[0] === '/__vault-layout') {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            return res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/${fixtureName}"></script></body></html>`);
          }
          if (req.url?.startsWith('/vault/icons/')) {
            calls.push({ path: req.url, cookie: req.headers.cookie, referer: req.headers.referer });
            if (req.url === '/vault/icons/unknown.example.test/icon.png' ||
                req.url === '/vault/icons/business.facebook.com/icon.png') {
              res.writeHead(200, { 'Content-Type': 'image/png' });
              return res.end(pixel);
            }
            if (req.url === '/vault/icons/redirect.example.test/icon.png') {
              res.writeHead(302, { Location: '/vault/icons/followed.example.test/icon.png' });
              return res.end();
            }
            if (req.url === '/vault/icons/mime.example.test/icon.png') {
              res.writeHead(200, { 'Content-Type': 'text/plain' });
              return res.end(pixel);
            }
            if (req.url === '/vault/icons/broken.example.test/icon.png') {
              res.writeHead(200, { 'Content-Type': 'image/png' });
              return res.end('not an image');
            }
            res.writeHead(404);
            return res.end();
          }
          next();
        });
      },
    }],
  });
  await server.listen();
  const origin = 'https://vault-fixture.example.test';
  const mouse = process.argv.includes('--mouse');
  browser = await startIsolatedChromium({
    prefix: 'getrich-vault-layout-',
    extraArgs: [
      `--ignore-certificate-errors-spki-list=${pin}`,
      `--host-resolver-rules=MAP vault-fixture.example.test:443 127.0.0.1:${server.httpServer.address().port}, MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE [::1]`,
      // Blink's hover-capable primary input. Verify the flag took effect below.
      ...(mouse ? ['--blink-settings=primaryHoverType=2,availableHoverTypes=2'] : []),
    ],
  });
  const ws = browser.socket;
  let seq = 0;
  const errors = [];
  const foreign = [];
  ws.addEventListener('message', ({ data }) => {
    const event = JSON.parse(data);
    if (event.method === 'Runtime.exceptionThrown') errors.push(event.params.exceptionDetails.exception?.description ?? event.params.exceptionDetails.text);
    if (event.method === 'Network.requestWillBeSent') {
      const url = new URL(event.params.request.url);
      if (/^https?:$/.test(url.protocol) && url.origin !== origin) foreign.push(url.origin);
    }
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { ws.removeEventListener('message', read); reject(Error(`CDP timeout: ${method}`)); }, 10000);
    function read({ data }) {
      const msg = JSON.parse(data);
      if (msg.id !== id) return;
      clearTimeout(timer); ws.removeEventListener('message', read);
      if (msg.error) reject(Error(JSON.stringify(msg.error))); else resolve(msg.result);
    }
    ws.addEventListener('message', read); ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description ?? 'Browser exception');
    return result.result.value;
  };
  const until = async (expression, label) => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) { if (await evaluate(expression)) return; await wait(100); }
    throw Error(`Timeout: ${label}; runtime errors: ${errors.join('; ')}`);
  };
  await call('Runtime.enable');
  await call('Page.enable');
  await call('Network.enable');
  if (desktopIcons) {
    await call('Network.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/142.0.0.0' });
    await call('Page.addScriptToEvaluateOnNewDocument', { source: `
      localStorage.setItem('getrich.desktop.activeServer', location.origin);
      window.iconBridge=[];
      window.iconTickets=new Set();
      window.cancelledIcons=[];
      window.__TAURI_INTERNALS__={invoke:async(cmd,args)=>{
        if(cmd==='desktop_http_request')return {status:401,headers:{},body:'{}'};
        if(cmd==='desktop_begin_vault_icons'){
          if(args.serverUrl!==location.origin)throw Error('wrong ticket scope');
          const ticket=crypto.randomUUID();
          iconTickets.add(ticket);
          if(window.holdTicket)await new Promise(resolve=>{window.heldTicket=ticket;window.releaseTicket=resolve});
          return ticket;
        }
        if(cmd==='desktop_cancel_vault_icons'){
          cancelledIcons.push(args.ticket);
          return;
        }
        if(cmd!=='desktop_vault_site_icons')throw Error('unexpected command '+cmd);
        const {serverUrl,paths,ticket}=args;
        if(!iconTickets.delete(ticket))throw Error('unissued or reused ticket');
        window.iconBridge.push(args);
        if(serverUrl!==location.origin || !paths.length || paths.length>8)throw Error('invalid batch');
        return Promise.all(paths.map(async path=>{
          if(!path.startsWith('/vault/icons/'))throw Error('wrong icon mount');
          if(path.startsWith('/vault/icons/failed-'))return null;
          const r=await fetch(serverUrl+path,{cache:'no-store',redirect:'manual',credentials:'omit',referrerPolicy:'no-referrer'});
          const response={status:r.status,headers:{'content-type':r.headers.get('content-type')},
            bodyBase64:btoa(String.fromCharCode(...new Uint8Array(await r.arrayBuffer())))};
          if(window.holdIcon)await new Promise(resolve=>{window.releaseIcon=resolve});
          return response;
        }));
      }};
    ` });
  }
  const remoteIcons = `document.querySelector('[role=switch][aria-label="远程网站图标"]')`;
  const unlock = async (variant = 'default') => {
    await call('Page.navigate', { url: origin + '/__vault-layout?variant=' + variant });
    await until(`window.fixtureReady==='${variant}' && document.querySelectorAll(".vault-list-row").length===4 &&
      ${remoteIcons} && !${remoteIcons}.matches('[aria-disabled=true],[data-disabled],:disabled')`, 'fixture vault opened ' + variant);
  };
  const remoteRow = id => `document.querySelector(".vault-list-row[data-workspace-row=${id}] img[src^=blob]")?.naturalWidth`;
  const facebook = 'document.querySelector(".vault-list-row[data-workspace-row=two] img")';
  const refresh = size => evaluate(`window.fixtureSize=${size};[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='刷新').click()`);
  await unlock();
  await assertCenteredContent(evaluate, '[data-content-width="settings"]');
  assert.equal(await evaluate(`${remoteIcons}.getAttribute('aria-checked')`), 'false');
  assert.deepEqual(calls, [], 'unlock does not request any site icons');
  const bundled = await evaluate(`${facebook}.src`);
  assert.ok(bundled && !bundled.startsWith('blob:'));
  await evaluate(`${remoteIcons}.click()`);
  await until(`${remoteRow('one')} && ${remoteRow('two')}`, 'native service icons, including a known brand');
  await until('performance.getEntriesByName(location.origin + "/vault/icons/missing.example.test/icon.png").length===1', 'missing icon fallback');
  assert.deepEqual(calls.map(r => r.path).sort(), [
    '/vault/icons/business.facebook.com/icon.png', '/vault/icons/missing.example.test/icon.png', '/vault/icons/unknown.example.test/icon.png',
  ]);
  assert.equal(await evaluate(`!!${remoteRow('three')} || !!${remoteRow('four')}`), false);
  if (desktopIcons) assert.deepEqual(await evaluate('iconBridge.flatMap(b=>b.paths).sort()'), calls.map(r=>r.path).sort());
  await until('fixtureSnapshot().then(r=>r?.items?.length===3)', 'successes and negative cache saved');
  const saved = await evaluate('fixtureSnapshot()');
  assert.deepEqual(saved.keys, ['nonce', 'sealed']);
  assert.doesNotMatch(saved.wire, /example\.test|facebook|fixture|not-on-wire|iVBORw0|https:/i);
  assert.equal(saved.items.filter(([, , png])=>png.startsWith('iVBOR')).length, 2);

  await evaluate(`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='锁定保险库').click()`);
  await until(`!${remoteIcons} && !document.querySelector('.vault-list-row') && !activeIcons.size`, 'locked page revoked all icon URLs');
  for (const variant of ['owner', 'vault', 'service']) {
    await unlock(variant);
    assert.equal(await evaluate(`${remoteIcons}.getAttribute('aria-checked')`), 'false', variant + ' did not inherit opt-in');
    assert.equal(await evaluate('fixtureSnapshot()'), null);
  }
  await unlock('offline');
  await until(`${remoteRow('one')} && ${remoteRow('two')}`, 'fresh page resumes from encrypted snapshot');
  assert.equal(await evaluate(`${remoteIcons}.getAttribute('aria-checked')`), 'true');
  await evaluate('window.edgeCases=true');
  await refresh(0);
  await until("!!document.querySelector('.vault-list-row[data-workspace-row=redirect]')", 'new hosts displayed while offline');
  await wait(200);
  assert.equal(calls.length, 3, 'no additional request on lock, switching identities, unlocking from cache or offline');
  await evaluate("delete navigator.onLine;window.dispatchEvent(new Event('online'))");
  await until('fixtureSnapshot().then(r=>r?.items?.length===7)', 'failed requests recorded separately');
  assert.deepEqual(calls.slice(3).map(r=>r.path).sort(), [
    '/vault/icons/accounts.google.com/icon.png', '/vault/icons/broken.example.test/icon.png',
    '/vault/icons/mime.example.test/icon.png', '/vault/icons/redirect.example.test/icon.png',
  ], 'no redirects, empty URIs, re-prompts, or guessed domains');
  assert.equal(await evaluate('document.querySelectorAll(".vault-list-row img[src^=blob]").length'), 0);
  assert.equal(await evaluate('!!document.querySelector(".vault-list-row[data-workspace-row=fallback] svg")'), true);
  assert.equal((await evaluate('fixtureSnapshot()')).items.filter(([, , png])=>png).length, 2);
  assert.deepEqual(foreign, []);
  assert.ok(calls.every(r => !r.cookie && !r.referer));
  await evaluate('window.edgeCases=false');
  await refresh(0);
  await until(remoteRow('two'), 'cached icon after list refresh');
  await evaluate(`${remoteIcons}.click()`);
  await until('!activeIcons.size && !document.querySelector(".vault-list-row img[src^=blob]")', 'disabling restores local icons');
  assert.equal(await evaluate(`${facebook}.src`), bundled);
  await until('fixtureSnapshot().then(r=>r===null)', 'disabling removes the remembered consent and cache');
  await unlock('disabled');
  assert.equal(await evaluate(`${remoteIcons}.getAttribute('aria-checked')`), 'false');
  assert.equal(calls.length, 7);
  console.log(`Vault icons (${desktopIcons ? 'simulated Windows IPC' : 'web'}): opt-in, service priority, fallback, cache, isolation and lock verified.`);
  assert.equal(await evaluate('document.querySelector(".workspace-nav-row[data-workspace-row=all] .workspace-nav-count").textContent'), '4');
  const row = 'document.querySelector(".vault-list-row[data-workspace-row=one]")';
  const actions = `${row}.querySelector(".vault-row-actions")`;
  const geometry = () => evaluate(`(() => {
    const tag = ${row}.querySelector(".vault-type-tag").getBoundingClientRect();
    const buttons = ${actions}.getBoundingClientRect();
    const box = ${row}.getBoundingClientRect();
    return { tagX: tag.x, tagRight: tag.right, tagWidth: tag.width, actionsRight: buttons.right,
      actionsWidth: buttons.width, px: box.x + 20, py: box.y + 15 };
  })()`);
  const move = (x, y) => call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  const clearRow = async () => {
    await move(0, 0);
    await evaluate('document.activeElement.blur()');
    await until(`!${row}.matches(':hover, :focus-within')`, 'vault row idle');
  };
  // Headless Chromium can report a non-hover primary input even at desktop widths.
  await clearRow();
  const canHover = await evaluate('matchMedia("(hover: hover)").matches');
  if (mouse) assert.ok(canHover, 'the mouse regression requires a hover-capable input');
  const before = await geometry();
  assert.ok(before.tagWidth > 0 && before.actionsWidth > 0 && before.tagX >= before.actionsRight);
  const verifyActions = async (opacity, label) => {
    await until(`getComputedStyle(${actions}).opacity === '${opacity}'`, label);
    assert.deepEqual(await geometry(), before, `${label}: row layout changed`);
  };
  await verifyActions(canHover ? '0' : '1', 'idle vault actions');
  await move(before.px, before.py);
  if (canHover) await until(`${row}.matches(':hover')`, 'pointer entered vault row');
  await verifyActions('1', 'vault actions under pointer');
  await clearRow();
  await verifyActions(canHover ? '0' : '1', 'vault actions after pointer exit');
  await evaluate(`${row}.querySelector('.vault-item-row').focus({preventScroll:true})`);
  for (const type of ['keyDown', 'keyUp']) {
    await call('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  }
  await until(`!!${actions}.querySelector('button:focus-visible')`, 'keyboard focus reached vault actions');
  await verifyActions('1', 'keyboard-accessible vault actions');
  await clearRow();
  const nativePoints = await evaluate('navigator.maxTouchPoints');
  const touchPoints = nativePoints === 1 ? 2 : 1;
  try {
    await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: touchPoints });
    await until(`navigator.maxTouchPoints === ${touchPoints} && matchMedia("(hover: none)").matches`, 'touch input active');
    await verifyActions('1', 'touch actions visible without hover or focus');
  } finally {
    await call('Emulation.setTouchEmulationEnabled', { enabled: false });
  }
  // Disabling touch restores the runner's actual input, which can differ from
  // the synthetic mouse selected by Blink's startup flags on headless Linux.
  await until(`navigator.maxTouchPoints === ${nativePoints}`, 'native touch capability restored');
  const restoredHover = await evaluate('matchMedia("(hover: hover)").matches');
  if (!mouse) assert.equal(restoredHover, canHover, 'native hover capability restored');
  await verifyActions(restoredHover ? '0' : '1', 'vault actions after touch emulation');
  console.log(`Vault actions: ${mouse ? 'mouse' : 'default'} hover=${canHover}, restored hover=${restoredHover}, pointer, keyboard, and touch layout verified.`);

  // Count website parsing independently of machine speed. No-match input should
  // never reclassify the same vault, even while a platform is selected.
  await evaluate(`window.siteParses=0;window.originalURL=URL;
    window.URL=class extends URL{constructor(...args){super(...args);if(this.hostname.startsWith("site"))siteParses++;}};true`);
  const size = 250;
  await refresh(size);
  await until(`document.querySelectorAll('.vault-list-row').length===${size} &&
    document.querySelectorAll('.workspace-nav-row[data-workspace-row^="platform:"]').length===${size}`, 'large vault loaded');
  const initialParses = await evaluate('siteParses');
  assert.ok(initialParses >= size && initialParses <= size * 2, `expected linear website parsing, got ${initialParses}`);
  await evaluate(`window.siteParses=0;document.querySelector('input[aria-label="搜索保险库"]').focus()`);
  await call('Input.insertText', { text: 'nomatch' });
  await until('document.querySelectorAll(".vault-list-row").length===0', 'search filtered all results');
  const site = `document.querySelector('.workspace-nav-row[data-workspace-row="platform:host:site7.example.test"]')`;
  assert.equal(await evaluate(`${site}.querySelector('.workspace-nav-count').textContent`), '1');
  await evaluate(`${site}.click()`);
  await until(`${site}.getAttribute("aria-current")==="page"`, 'selected platform');
  assert.equal(await evaluate('siteParses'), 0, 'search and filter use the current index');
  await evaluate(`const search=document.querySelector('input[aria-label="搜索保险库"]');search.focus();search.select()`);
  await call('Input.insertText', { text: 'Entry' });
  await until(`document.querySelectorAll('.vault-list-row').length===1 && !!document.querySelector('.vault-list-row[data-workspace-row="entry7"]')`, 'platform matches correct entry');
  await evaluate(`window.URL=originalURL;document.querySelector('.workspace-nav-row[data-workspace-row="all"]').click();search.focus();search.select()`);
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
  await until(`search.value==='' && document.querySelectorAll('.vault-list-row').length===${size}`, 'cleared search');
  await refresh(0);
  await until(`document.querySelectorAll('.vault-list-row').length===4 && !${site}`, 'old index discarded on refresh');
  console.log(`Vault: ${size} websites, ${initialParses} URL parses at load, zero on no-match search and platform selection.`);

  await evaluate(`[...document.querySelectorAll("button")].find(b=>b.textContent.includes("新建项目")).click()`);
  await until('[...document.querySelectorAll("[role=menuitem]")].some(b=>b.textContent.includes("卡片"))', 'card menu opened');
  await evaluate(`[...document.querySelectorAll("[role=menuitem]")].find(b=>b.textContent.includes("卡片")).click()`);
  await until('!!document.querySelector(".vault-item-form")', 'new card form');
  await evaluate('Promise.all(document.getAnimations().filter(a=>Number.isFinite(a.effect.getComputedTiming().endTime)).map(a=>a.finished.catch(()=>{})))');
  const fieldSlots = ["workspace-input", "select-trigger", "input-group", "workspace-textarea"];
  const fieldStyle = (slot) => evaluate(`(()=>{const e=[...document.querySelectorAll('.vault-item-form [data-slot="'+${JSON.stringify(slot)}+'"]')].find(x=>!x.disabled);const c=getComputedStyle(e),r=e.getBoundingClientRect();return {color:c.borderTopColor,width:c.borderTopWidth,shadow:c.boxShadow,rect:[r.x,r.width,r.height]};})()`);
  async function verifyFields(theme) {
    const states = await Promise.all(fieldSlots.map(fieldStyle));
    assert.equal(new Set(states.map(s=>s.color)).size, 1, `${theme} field border mismatch: ${JSON.stringify(states)}`);
    assert.equal(new Set(states.map(s=>s.width)).size, 1, `${theme} field width mismatch: ${JSON.stringify(states)}`);
    assert.equal(states[0].width, '1px');
    // Move focus with keyboard modality, then verify the visible focus treatment
    // does not alter border thickness or the control's measured geometry.
    await call('Input.dispatchKeyEvent', { type:'keyDown', key:'Tab', code:'Tab', windowsVirtualKeyCode:9 });
    await call('Input.dispatchKeyEvent', { type:'keyUp', key:'Tab', code:'Tab', windowsVirtualKeyCode:9 });
    for (const slot of fieldSlots) {
      await evaluate(`(()=>{const e=[...document.querySelectorAll('.vault-item-form [data-slot="'+${JSON.stringify(slot)}+'"]')].find(x=>!x.disabled);(e.querySelector('input')??e).focus({preventScroll:true});})()`);
      const focused = await fieldStyle(slot);
      const before = states[fieldSlots.indexOf(slot)];
      assert.equal(focused.width,before.width,`${theme} ${slot} focus width`);
      assert.equal(focused.color,before.color,`${theme} ${slot} focus color`);
      assert.deepEqual(focused.rect,before.rect,`${theme} ${slot} focus geometry`);
      assert.notEqual(focused.shadow,'none',`${theme} ${slot} focus ring`);
    }
    return states[0].color;
  }
  const light = await verifyFields('light');
  await evaluate('document.activeElement.blur();document.documentElement.classList.add("dark");new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
  await evaluate('Promise.all(document.getAnimations().filter(a=>Number.isFinite(a.effect.getComputedTiming().endTime)).map(a=>a.finished.catch(()=>{})))');
  const dark = await verifyFields('dark');
  assert.notEqual(light, dark);
  await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  await wait(150);
  assert.equal(await evaluate('(()=>{const f=document.querySelector(".vault-item-form");return f.scrollWidth<=f.clientWidth+1;})()'), true);
  assert.equal(calls.length, 7, 'disabled icons remain local even on a large vault refresh');
  if (desktopIcons) {
    // Bypass virtualization only here to exercise more than 128 attempted
    // hosts in one unlocked session without scrolling through hundreds of rows.
    await evaluate(`(async()=>{
      const {VaultSiteIconSession}=await import('/src/features/vault/vault-site-icons.ts');
      window.newIconSession=(authorize=async()=>{})=>new VaultSiteIconSession(location.origin+'/vault',null,[],authorize);
      window.bulk=newIconSession();
      window.iconBridge.length=0;
      window.received=[];
      for(let i=0;i<130;i++)bulk.subscribe('failed-'+i+'.example.test',()=>{});
      for(let i=0;i<2;i++)bulk.subscribe('business.facebook.com',src=>{if(src)received.push(src)});
    })()`);
    await until('received.length===2', 'two subscribers receive the 131st icon after 130 misses');
    assert.equal(await evaluate('received[0]===received[1] && activeIcons.has(received[0])'), true);
    const batches = await evaluate('iconBridge.map(b=>b.paths)');
    assert.ok(batches.every(paths=>paths.length>0 && paths.length<=8));
    assert.deepEqual(batches.flat(), [
      ...Array.from({length:130},(_,i)=>`/vault/icons/failed-${i}.example.test/icon.png`),
      '/vault/icons/business.facebook.com/icon.png',
    ]);
    await evaluate(`window.holdIcon=true;bulk.subscribe('unknown.example.test',src=>{if(src)received.push(src)});true`);
    await until("typeof window.releaseIcon==='function'", 'desktop response held before delivery');
    await evaluate(`bulk.subscribe('failed-queued.example.test',()=>{});bulk.close();true`);
    await until('cancelledIcons.includes(iconBridge.at(-1).ticket)', 'lock cancels the in-flight desktop ticket');
    await evaluate('releaseIcon();true');
    await wait(150);
    assert.deepEqual(await evaluate('[received.length,activeIcons.size,iconBridge.length]'), [2,0,batches.length+1],
      'close revokes existing icons, cancels queued work, and ignores a successful late IPC response');
    await evaluate(`window.holdTicket=true;
      window.pendingIcons=newIconSession();
      pendingIcons.subscribe('never-requested.example.test',()=>{});true`);
    await until("typeof window.releaseTicket==='function'", 'desktop ticket held during lock');
    await evaluate('pendingIcons.close();releaseTicket();true');
    await until('cancelledIcons.includes(heldTicket)', 'late ticket cancelled before request');
    assert.equal(await evaluate('iconBridge.length'), batches.length+1);
    await evaluate(`window.holdTicket=false;
      const denied=newIconSession(async()=>{throw Error('fixture access revoked')});
      denied.subscribe('no-access.example.test',src=>{window.deniedIcon=src});true`);
    await until('window.deniedIcon===null', 'denied lifecycle check invalidates the visible icon');
    assert.equal(await evaluate('iconBridge.length'), batches.length+1, 'denied access never reaches IPC');
    await evaluate(`window.holdTicket=true;window.holdIcon=false;window.releaseTicket=null;
      window.waking=newIconSession(async()=>{if(window.wakeCheck)await window.wakeCheck});
      waking.subscribe('unknown.example.test',src=>{window.wakeIcon=src});true`);
    await until("typeof window.releaseTicket==='function'", 'ticket pending before reconnect');
    await evaluate(`window.wakeCheck=new Promise(resolve=>{window.grant=resolve});
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
      window.holdTicket=false;releaseTicket();true`);
    await until('cancelledIcons.includes(heldTicket) || iconBridge.length>'+ (batches.length+1), 'pre-wake ticket settled');
    assert.equal(await evaluate('iconBridge.length'), batches.length+1, 'pre-wake ticket cannot send paths during revalidation');
    await evaluate('grant();true');
    await until('!!window.wakeIcon','reconnected ticket requested after authorization');
    await evaluate('waking.close();true');
    console.log('Vault IPC: 130 misses, bounded batches, deduplication, ticket cancellation and late response on lock verified.');
  }
  // Revalidate an already draining queue, not just fresh subscribes. Hold
  // only the first batch, then let it finish during the next access check.
  await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 960, deviceScaleFactor: 1, mobile: false });
  for (const event of ['visibilitychange', 'online']) {
    await unlock(event);
    await refresh(30);
    await until('document.querySelectorAll(".vault-list-row").length===30', 'large fixture loaded');
    await evaluate(`(()=>{
      const send=window.fetch;
      const held=new Promise(resolve=>{window.releaseBatch=resolve});
      window.sent=0;
      window.fetch=async(...args)=>{
        if(String(args[0]).includes('/vault/icons/') && ++window.sent<=8)await held;
        return send(...args);
      };
      ${remoteIcons}.click();
    })()`);
    await until('sent===8', 'held first icon batch');
    await evaluate(`(()=>{
      const access=new Promise(resolve=>{window.resumeAccess=resolve});
      window.checking=0;
      window.checkAccess=()=>{window.checking++;return access};
      if('${event}'==='visibilitychange'){
        Object.defineProperty(document,'hidden',{value:true,configurable:true});
        document.dispatchEvent(new Event('visibilitychange'));
        delete document.hidden;
        document.dispatchEvent(new Event('visibilitychange'));
      }else{
        window.dispatchEvent(new Event('offline'));
        window.dispatchEvent(new Event('online'));
      }
      releaseBatch();
    })()`);
    await until('sent>8 || window.checking>='+(event==='online'?1:2), 'old batch interrupted during revalidation');
    assert.equal(await evaluate('sent'), 8, event+' must block the next batch until revalidated');
    await evaluate('resumeAccess();true');
    await until('sent>8', 'remaining visible icons resumed after authorization');
    await evaluate(`${remoteIcons}.click()`);
    await until('fixtureSnapshot().then(r=>!r)', 'opt-out fenced pending batch');
  }
  console.log('Vault icons: in-flight batches revalidated on foreground and reconnect.');
  const peerResult = await evaluate(`(async()=>{
    const a=await connectIconStore(), b=await connectIconStore(), c=await connectIconStore();
    const {IconCache}=await import('/src/features/vault/vault-icon-cache.ts');
    const {VaultSiteIconSession}=await import('/src/features/vault/vault-site-icons.ts');
    const host='shared.example.test', base=location.origin+'/vault';
    let session;
    try{
      await a.enable();
      const one=new IconCache(base,await a.restore()), two=new IconCache(base,await b.restore());
      one.update(host,'${pixel.toString('base64')}');
      two.update(host,null);
      two.update('other.example.test',null);
      await a.save(one);
      await b.save(two);
      one.update('one.example.test',null);
      two.update('two.example.test',null);
      await Promise.all([a.save(one),b.save(two)]);
      const rows=await a.restore();
      // A third window was still showing the off switch while A enabled it.
      await c.enable();
      const other=new IconCache(base,[]);
      other.update('third.example.test',null);
      await c.save(other);
      const afterEnable=await a.restore();
      session=new VaultSiteIconSession(base,b,await b.restore(),async()=>{});
      other.update('late.example.test','${pixel.toString('base64')}');
      await c.save(other);
      const visible=await new Promise(resolve=>session.subscribe('late.example.test',src=>resolve(activeIcons.has(src))));
      return [rows.length,!!rows.find(row=>row[0]===host)?.[2],afterEnable.length,visible];
    }finally{session?.close();await a.disable();a.close();b.close();c.close()}
  })()`);
  assert.deepEqual(peerResult,[4,true,5,true],'concurrent saves, late failures and enabling from a stale window must preserve and display successful icons');
  console.log('Vault icons: concurrent encrypted snapshot merges and visible fallback recovery verified.');
  assert.deepEqual(errors, []);
  assert.deepEqual(foreign, []);
  console.log('Vault browser: local icons by default, explicit opt-in, same-origin icon dedupe, and stable narrow/light/dark layout verified.');
} finally {
  await browser?.close();
  await server?.close();
  await rm(fixturePath, { force: true });
  await rm(directory, { recursive: true, force: true });
}
