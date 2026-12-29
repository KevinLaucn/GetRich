// Isolated desktop-updater UI fixture. The Tauri bridge is fully mocked: no update installation.
import assert from 'node:assert/strict';
import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { createServer } from 'vite';
import { startIsolatedChromium } from './isolated-chromium.mjs';

const frontend = fileURLToPath(new URL('../../app/frontend/', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'getrich-updater-'));
const name = `desktop-updater-fixture-${process.pid}.html`;
const path = join(frontend, name);
let browser, vite;
const fixture = `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div>
<script type="module">
import React from 'react';
import {createRoot} from 'react-dom/client';
import {ThemeProvider} from 'next-themes';
import '/src/styles/index.css';
import {NotificationHost,notify} from '/src/components/common/notifications/index.ts';
import {DesktopUpdateDialog,openDesktopUpdateDialog} from '/src/features/desktop/DesktopUpdateDialog.tsx';
const meta='GetRich 0.1.63\\nClient source: https://example.test/CLIENT-SOURCE.txt\\nLicenses: https://example.test/CLIENT-LICENSES.txt';
const status={state:'available',channel:'stable',currentVersion:'0.1.62',available:{version:'0.1.63',channel:'stable',releaseNotes:meta},downloadedBytes:0};
window.calls=[];
window.statusFixture=status;
window.notify=notify;
window.settings={autoCheckUpdates:true};
const interval=window.setInterval.bind(window);
window.setInterval=(fn,ms,...args)=>{if(ms===3600000) window.pollUpdate=fn; return interval(fn,ms,...args)};
window.__TAURI_INTERNALS__={invoke:async(cmd,args)=>{
 calls.push({cmd,args});
 if(cmd==='desktop_bootstrap_state')return {updateStatus:status,settings:window.settings};
 if(cmd==='desktop_get_settings')return window.settings;
 if(cmd==='desktop_check_updates')return {...status};
 if(cmd==='desktop_update_status')return {...status};
 if(cmd==='desktop_open_external_url')return;
 throw Error('Unexpected updater command: '+cmd);
}};
window.showNotes=(text)=>{status.available={...status.available,releaseNotes:text};openDesktopUpdateDialog();};
window.showStage=(state)=>{Object.assign(status,{state,downloadedBytes:2,totalBytes:100});openDesktopUpdateDialog();};
window.openDialog=openDesktopUpdateDialog;
createRoot(document.getElementById('root')).render(React.createElement(ThemeProvider,{attribute:'class'},
 React.createElement(NotificationHost),React.createElement(DesktopUpdateDialog),
 React.createElement('button',{id:'work',onClick:()=>window.touched=true},'继续工作')));
</script></body></html>`;

try {
  await writeFile(path, fixture, { flag: 'wx' });
  vite = await createServer({
    root: frontend,
    configFile: join(frontend, 'vite.config.js'),
    cacheDir: join(temp, 'vite-cache'),
    server: { host: '127.0.0.1', port: 0, hmr: false },
  });
  await vite.listen();
  const origin = 'http://127.0.0.1:' + vite.httpServer.address().port;
  browser = await startIsolatedChromium({ prefix: 'getrich-updater-ui-' });
  const { socket } = browser;
  let sequence = 0;
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      const signal = AbortSignal.timeout(12000);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      const listener = ({ data }) => {
        const msg = JSON.parse(data);
        if (msg.id !== id) return;
        socket.removeEventListener('message', listener);
        msg.error ? reject(Error(msg.error.message)) : resolve(msg.result);
      };
      socket.addEventListener('message', listener, { signal });
      socket.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const out = await call('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (out.exceptionDetails)
      throw Error(out.exceptionDetails.exception?.description ?? expression);
    return out.result.value;
  };
  const until = async (expression) => {
    for (let i = 0; i < 150; i++) {
      try {
        if (await evaluate(expression)) return;
      } catch {}
      await wait(70);
    }
    throw Error(
      'not observed: ' +
        expression +
        ' / ' +
        JSON.stringify(await evaluate('document.body?.innerText')),
    );
  };
  const hasText = (text) => 'document.body.innerText.includes(' + JSON.stringify(text) + ')';
  const checkHeader = async () => {
    const header = await evaluate(`(() => {
      const dialog = document.querySelector('[role=dialog]');
      const head = dialog.querySelector('[data-slot=dialog-header]');
      const style = getComputedStyle(head);
      const center = el => el.getBoundingClientRect().left + el.getBoundingClientRect().width / 2;
      const logo = head.querySelector('img');
      return {
        color: style.backgroundColor, image: style.backgroundImage, divider: style.borderBottomWidth,
        surface: getComputedStyle(dialog).backgroundImage,
        logoLoaded: logo.complete && logo.naturalWidth > 0,
        offsets: [logo, head.querySelector('[data-slot=dialog-title]'), head.querySelector('[data-slot=dialog-description]')]
          .map(el => Math.abs(center(el) - center(dialog))),
      };
    })()`);
    assert.equal(header.color, 'rgba(0, 0, 0, 0)');
    assert.equal(header.image, 'none');
    assert.equal(header.divider, '0px');
    assert.ok(header.logoLoaded);
    assert.ok(header.offsets.every(offset => offset <= 1), 'Off-center update header: ' + header.offsets);
    return header.surface;
  };
  await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await call('Page.enable');
  await call('Network.enable');
  await call('Network.setBlockedURLs', { urls: [origin + '/api/*', 'https://*/*'] });
  await call('Page.navigate', { url: origin + '/' + name });
  await until('window.calls?.some(c=>c.cmd==="desktop_bootstrap_state")');
  await until('calls.some(c=>c.cmd==="desktop_check_updates")');
  await wait(350);
  assert.equal(await evaluate('!!document.querySelector("[role=dialog]")'), false, 'background check stole focus');
  await until('!!document.querySelector("[data-event=updateAvailable][data-placement=corner]")');
  assert.equal(await evaluate('!!document.querySelector("[data-event=updateAvailable] img")'), false);
  const clickAt = async selector => {
    await until(`(() => {const el=document.querySelector(${JSON.stringify(selector)});const r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));})()`);
    const point=await evaluate(`(() => {const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    for(const type of ['mousePressed','mouseReleased']) await call('Input.dispatchMouseEvent',{...point,type,button:'left',clickCount:1});
  };
  await clickAt('#work');
  await until('window.touched===true');
  await clickAt('[data-event=updateAvailable] .workspace-notification__close');
  await until('!document.querySelector("[data-event=updateAvailable]")');
  await evaluate('pollUpdate()');
  await until('calls.filter(c=>c.cmd==="desktop_check_updates").length===2');
  await wait(350);
  assert.equal(await evaluate('!!document.querySelector("[data-event=updateAvailable],[role=dialog]")'), false);
  await evaluate('statusFixture.available.version="0.1.64";settings.ignoredUpdateVersion="0.1.64";pollUpdate()');
  await until('calls.filter(c=>c.cmd==="desktop_check_updates").length===3');
  await wait(350);
  assert.equal(await evaluate('!!document.querySelector("[data-event=updateAvailable],[role=dialog]")'), false);
  await evaluate('statusFixture.available.version="0.1.65";pollUpdate()');
  await until(hasText('0.1.65'));
  await evaluate('statusFixture.available.version="0.1.63"');
  await clickAt('[data-event=updateAvailable] .workspace-notification__action');
  await until(hasText('此版本未提供详细更新说明。'));
  await until('!document.querySelector("[data-event=updateAvailable]")');
  await evaluate('document.querySelector("[role=dialog] img").decode()');
  assert.match(await checkHeader(), /radial-gradient/);
  assert.equal(await evaluate(hasText('Client source:')), false);
  await evaluate(
    'Array.from(document.querySelectorAll("button")).find(b=>b.textContent.trim()==="查看源代码").click()',
  );
  await until(
    'calls.some(c=>c.cmd==="desktop_open_external_url"&&c.args.url==="https://example.test/CLIENT-SOURCE.txt")',
  );
  const long =
    'GetRich 0.1.63\n## Gmail 同步修复\n- 修复同步逻辑\n\n## 界面优化\n' +
    'a'.repeat(1200) +
    '\n<img src=x onerror=alert(1)>\n\nClient source: https://example.test/CLIENT-SOURCE.txt\nLicenses: https://example.test/CLIENT-LICENSES.txt';
  await evaluate('showNotes(' + JSON.stringify(long.replaceAll('\\n', '\n')) + ')');
  await until(hasText('Gmail 同步修复'));
  await until(hasText('界面优化'));
  assert.equal(
    await evaluate('document.querySelector("[aria-label=更新内容] h3")?.textContent'),
    'Gmail 同步修复',
  );
  assert.equal(
    await evaluate('document.querySelector("[aria-label=更新内容] li")?.textContent'),
    '修复同步逻辑',
  );
  await until(hasText('开源许可证'));
  assert.equal(await evaluate(hasText('Client source:')), false);
  assert.equal(await evaluate('!!document.querySelector("[aria-label=更新内容] img")'), false);
  assert.equal(await evaluate(hasText('此版本未提供详细更新说明。')), false);
  await wait(120);
  const geometry = `(() => {const d=document.querySelector('[role=dialog]'),s=d.querySelector('[aria-label=更新内容]'),t=s.querySelector('.whitespace-pre-wrap');return {width:d.getBoundingClientRect().width,dialog:d.scrollWidth-d.clientWidth,section:s.scrollWidth-s.clientWidth,text:t.scrollWidth-t.clientWidth}})()`;
  const wide = await evaluate(geometry);
  assert.ok(wide.width >= 470, `Expected wider dialog, got ${JSON.stringify(wide)}`);
  for (const key of ['dialog', 'section', 'text'])
    assert.ok(wide[key] <= 1, `Wide horizontal overflow: ${JSON.stringify(wide)}`);
  await call('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 760,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await wait(180);
  const narrow = await evaluate(geometry);
  assert.ok(narrow.width <= 390 && narrow.width > 0);
  for (const key of ['dialog', 'section', 'text'])
    assert.ok(narrow[key] <= 1, `Narrow horizontal overflow: ${JSON.stringify(narrow)}`);
  await checkHeader();
  await evaluate('showStage("downloading")');
  await until(hasText('后台下载'));
  assert.ok(await evaluate(hasText('2%')));
  assert.match(await checkHeader(), /radial-gradient/);
  await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await until('document.documentElement.classList.contains("dark")');
  await checkHeader();
  await evaluate('showStage("verifying")');
  await until(hasText('正在校验更新包'));
  assert.equal(await evaluate('!!document.querySelector("[data-dialog-corner-close]")'), false);
  await checkHeader();
  assert.equal(await evaluate('calls.some(c=>/download|install/.test(c.cmd))'), false);
  console.info(
    'Metadata-only fallback, secure legal links, real note text, wide and 390px layout, no horizontal overflow:',
    { wide, narrow },
  );
} finally {
  await browser?.close();
  await vite?.close();
  await rm(path, { force: true });
  await rm(temp, { recursive: true, force: true });
}
