// The actual history, shared translation hooks and HTTP SDK run in isolated Chromium.
// No mail account, provider or real backend is contacted.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { createServer } from 'vite';
import { startIsolatedChromium } from './isolated-chromium.mjs';

const frontend = fileURLToPath(new URL('../../app/frontend/', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'getrich-chat-translation-'));
const name = `chat-translation-fixture-${process.pid}.html`;
const path = join(frontend, name);
let browser, vite;
const fixture = `<!doctype html><html><head><meta charset="utf-8"></head><body><main id="root"></main><script type="module">
import React,{useState,useRef,useEffect} from 'react';
import {createRoot} from 'react-dom/client';
import {QueryClientProvider} from '@tanstack/react-query';
import {ThemeProvider} from 'next-themes';
import '/src/styles/index.css';
import '/src/features/chat/chat-workspace.css';
import {ChatMessageHistory} from '/src/features/chat/ChatMessageHistory.tsx';
import {appQueryClient,setActiveCacheScope} from '/src/lib/query-client';
let scope=(email)=>setActiveCacheScope({serverOrigin:location.origin,accountEmail:email,dataSource:'live'});
scope('alice@example.test');
const preferences={enabled:false,mode:'manual',provider:'ai',targetLanguage:'zh-CN',aiProviderId:null,aiModelId:null};
const m=(id,text)=>({id,text,author:'visitor',time:'12:00',label:'12:00',dateTime:'2026-12-26T12:00:00Z',day:'今天'});
const initial=[m('one','First message'),m('two','Second message'),{...m('caption','File caption'),attachments:[{id:'file',name:'sample.txt',type:'text/plain',size:1}]}];
window.requests=[];window.hold=false;window.fail=false;
window.fetch=async(input,init)=>{
 const req=input instanceof Request?input:new Request(new URL(input,location.origin),init);const url=new URL(req.url);
 if(url.pathname==='/api/account/mail-translation/preferences')return Response.json(preferences);
 if(url.pathname==='/api/account/translation/text') {
   const body=await req.json();requests.push(body.text);
   if(window.hold)await new Promise(r=>{window.releaseTranslation=r});
   if(window.fail)return Response.json({error:'integration_disabled'},{status:409});
   return Response.json({translatedText:'译文：'+body.text+' <img src=x>',targetLanguage:'zh-CN',provider:'ai'});
 }
 throw Error('Unmocked request '+url.pathname);
};
function App(){
 const scrollElementRef=useRef(null);
 const [messages,setMessages]=useState(initial);
 useEffect(()=>{window.edit=()=>setMessages(old=>old.map(x=>x.id==='two'?{...x,text:'Updated second'}:x));window.switchScope=()=>scope('bob@example.test')},[]);
 return React.createElement('div',{ref:scrollElementRef,className:'h-screen overflow-y-auto'},
 React.createElement(ChatMessageHistory,{messages,scrollElementRef,refreshing:false,contact:'Fixture',identity:'conversation',channel:'whatsapp',example:false}));
}
createRoot(document.getElementById('root')).render(React.createElement(ThemeProvider,{attribute:'class'},React.createElement(QueryClientProvider,{client:appQueryClient},React.createElement(App))));
</script></body></html>`;
try {
  await writeFile(path, fixture, { flag: 'wx' });
  vite = await createServer({
    root: frontend,
    configFile: join(frontend, 'vite.config.js'),
    cacheDir: join(temp, 'vite'),
    server: { host: '127.0.0.1', port: 0, hmr: false },
  });
  await vite.listen();
  const origin = 'http://127.0.0.1:' + vite.httpServer.address().port;
  browser = await startIsolatedChromium({ prefix: 'getrich-chat-translation-' });
  const { socket } = browser;
  let seq = 0;
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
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
    for (let i = 0; i < 180; i++) {
      try {
        if (await evaluate(expression)) return;
      } catch {}
      await wait(70);
    }
    throw Error(
      'Not observed: ' +
        expression +
        ' / ' +
        JSON.stringify(await evaluate('document.body?.innerText')),
    );
  };
  const row = (index) => `document.querySelectorAll('.cx-turn-row')[${index}]`;
  const click = (index, label) =>
    evaluate(`${row(index)}.querySelector('button[aria-label="${label}"]').click()`);
  const has = (index, text) => `${row(index)}.innerText.includes(${JSON.stringify(text)})`;
  await call('Page.enable');
  await call('Network.enable');
  await call('Network.setBlockedURLs', { urls: [origin + '/api/*', 'https://*/*'] });
  await call('Page.navigate', { url: origin + '/' + name });
  await until("document.querySelectorAll('button[aria-label=翻译消息]:not(:disabled)').length===3");
  assert.equal(await evaluate('requests.length'), 0);
  // All grouped messages, including attachment caption, expose date then button.
  for (let i = 0; i < 3; i++) {
    assert.equal(
      await evaluate(
        `!!${row(i)}.querySelector('.cx-bubble-meta time + * button[aria-label=翻译消息], .cx-bubble-meta time + button[aria-label=翻译消息]')`,
      ),
      true,
    );
  }
  await evaluate(
    `(() => {const button=${row(0)}.querySelector('button[aria-label="翻译消息"]');button.click();button.click()})()`,
  );
  await until(has(0, '译文：First message'));
  assert.equal(await evaluate('requests.length'), 1);
  assert.equal(
    await evaluate(`!!${row(0)}.querySelector('[data-slot=chat-translated-text] img')`),
    false,
  );
  assert.equal(await evaluate("!!document.querySelector('[data-slot=popover-content]')"), false);
  await click(0, '显示原文');
  await until(`!${has(0, '译文：')}`);
  await click(0, '翻译消息');
  await until(has(0, '译文：First message'));
  assert.equal(await evaluate('requests.length'), 1, 'Cached toggle repeated provider request');
  await evaluate('window.hold=true');
  await click(1, '翻译消息');
  await until('requests.length===2&&typeof releaseTranslation==="function"');
  await evaluate('edit();releaseTranslation();window.hold=false');
  await until(has(1, 'Updated second'));
  assert.equal(await evaluate(has(1, '译文：Second message')), false);
  await click(1, '翻译消息');
  await until(has(1, '译文：Updated second'));
  await evaluate('window.fail=true');
  await click(2, '翻译消息');
  await until(has(2, '所选翻译服务已停用'));
  assert.equal(await evaluate(has(2, 'File caption')), true);
  await evaluate('window.fail=false');
  await click(2, '重试翻译');
  await until(has(2, '译文：File caption'));
  assert.equal(await evaluate(has(2, 'sample.txt')), true);
  await evaluate('switchScope()');
  await until("document.querySelectorAll('button[aria-label=翻译消息]:not(:disabled)').length===3");
  for (let i = 0; i < 3; i++) assert.equal(await evaluate(has(i, '译文：')), false);
  console.info(
    'CHAT_TRANSLATION_PASS: manual-only shared preferences/SDK, date-following actions, grouped messages, file caption, original toggle/cache, delayed-source isolation, provider disabled inline error, account scope and safe text.',
  );
} finally {
  await browser?.close();
  await vite?.close();
  await rm(path, { force: true });
  await rm(temp, { recursive: true, force: true });
}
