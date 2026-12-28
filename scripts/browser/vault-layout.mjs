import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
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
    const fixtureOwner='fixture::owner@example.test';
    const origin=location.origin+'/vault';
    const item=(id:string,name:string,uri:string,restricted=false)=>({id,name,type:1,reprompt:0,
      username:restricted?undefined:'fixture',uri,uris:[{uri}],favorite:false,hasTotp:false,
      restricted,copyFields:restricted?[]:['username'],canEdit:!restricted,canTrash:!restricted});
    const dataset={items:[
      item('one','Unknown site','https://unknown.example.test/login?token=not-on-wire'),
      item('two','Facebook','https://facebook.com'),
      item('three','Missing icon','https://missing.example.test'),
      item('four','Restricted','https://private.example.test',true),
    ],folders:[],failures:0};
    const client={bindLifecycle(){return this;},checkLifecycle(){return Promise.resolve();},
      close(){},rpc(kind:string){
        if(kind!=='list')throw Error(kind);
        const size=Number(window.fixtureSize);
        if(!size)return Promise.resolve(dataset);
        return Promise.resolve({items:Array.from({length:size},(_,i)=>
          item('entry'+i,'Entry '+i,'https://site'+i+'.example.test/login')),folders:[],failures:0});
      }};
    stageVaultHandoff(fixtureOwner,origin,client as never);
    createRoot(document.getElementById('root')!).render(
      <VaultwardenOwnerContext.Provider value={fixtureOwner}>
        <div className="flex h-dvh min-h-0"><NativeVaultPage origin={origin}/></div>
      </VaultwardenOwnerContext.Provider>);
  `, { flag: 'wx' });
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nmf8AAAAASUVORK5CYII=', 'base64');
  server = await createServer({
    root, configFile: join(root, 'vite.config.js'),
    // The full browser gate keeps its own Vite server alive during this test.
    // Sharing optimized modules can load a second React in that server.
    cacheDir: join(directory, 'vite-cache'),
    server: { host: '127.0.0.1', port: 0, strictPort: true, hmr: false,
      https: { key: await readFile(key), cert: await readFile(cert) } },
    plugins: [{
      name: 'vault-layout-fixture',
      configureServer(vite) {
        vite.middlewares.use((req, res, next) => {
          if (req.url === '/__vault-layout') {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            return res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/${fixtureName}"></script></body></html>`);
          }
          if (req.url?.startsWith('/vault/icons/')) {
            calls.push({ path: req.url, cookie: req.headers.cookie, referer: req.headers.referer });
            if (req.url === '/vault/icons/unknown.example.test/icon.png') {
              res.writeHead(200, { 'Content-Type': 'image/png' });
              return res.end(pixel);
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
  ws.addEventListener('message', ({ data }) => {
    const event = JSON.parse(data);
    if (event.method === 'Runtime.exceptionThrown') errors.push(event.params.exceptionDetails.exception?.description ?? event.params.exceptionDetails.text);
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
  await call('Page.navigate', { url: origin + '/__vault-layout' });
  await until('document.querySelectorAll(".vault-list-row").length===4', 'fixture vault opened');
  await assertCenteredContent(evaluate, '[data-content-width="settings"]');
  const remoteIcons = `document.querySelector('[role=switch][aria-label="远程网站图标"]')`;
  assert.equal(await evaluate(`${remoteIcons}.getAttribute('aria-checked')`), 'false');
  assert.deepEqual(calls, [], 'unlock does not request any site icons');
  await evaluate(`${remoteIcons}.click()`);
  await until('!!document.querySelector(".vault-list-row[data-workspace-row=one] img[src^=blob]")?.naturalWidth', 'same-origin site icon');
  await until('performance.getEntriesByName(location.origin + "/vault/icons/missing.example.test/icon.png").length===1', 'missing icon fallback');
  assert.deepEqual(calls.map(r => r.path).sort(), [
    '/vault/icons/missing.example.test/icon.png', '/vault/icons/unknown.example.test/icon.png',
  ]);
  assert.ok(calls.every(r => !r.cookie && !r.referer));
  await evaluate(`${remoteIcons}.click()`);
  await until('!document.querySelector(".vault-list-row img[src^=blob]")', 'disabling restores local icons');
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
  const refresh = size => evaluate(`window.fixtureSize=${size};[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='刷新').click()`);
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
  assert.deepEqual(errors, []);
  console.log('Vault browser: local icons by default, explicit opt-in, same-origin icon dedupe, and stable narrow/light/dark layout verified.');
} finally {
  await browser?.close();
  await server?.close();
  await rm(fixturePath, { force: true });
  await rm(directory, { recursive: true, force: true });
}
