import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { startIsolatedChromium } from './isolated-chromium.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const frontend = resolve(root, 'app/frontend');
const port = Number(process.env.GETRICH_SESSION_FIXTURE_PORT || 4198);
assert.ok(Number.isInteger(port) && port > 1024 && port !== 4178);
const origin = 'http://127.0.0.1:' + port;
const name = 'session-scope-fixture-' + process.pid + '.html';
const path = resolve(frontend, name);
let browser, vite;
let logs = '';
const fixture = `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module">
import React,{useEffect,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {ThemeProvider} from 'next-themes';
import '/src/styles/index.css';
import {QuickTaskDialog} from '/src/components/common/QuickTaskDialog.tsx';
import {NotificationHost} from '/src/components/common/notifications/NotificationHost.tsx';
import {notify} from '/src/components/common/notifications/notification-service.ts';
import {createTaskAndRefresh} from '/src/services/tasks.ts';
import {useIntegrationHealthAlerts} from '/src/features/integrations/useIntegrationHealthAlerts.tsx';
import {requestApi,watchNotificationStream} from '/src/services/http-client.ts';
import {setActiveCacheScope,getMemoryCacheScope,getActiveCacheScopeKey,formatCacheScopeKey} from '/src/lib/query-client.ts';
const a={serverOrigin:'https://server-a.example.test',accountEmail:'alice@example.test',dataSource:'live'};
const b={serverOrigin:'https://server-b.example.test',accountEmail:'alice@example.test',dataSource:'live'};
const task={id:'123e4567-e89b-42d3-a456-426614174000',workspaceId:'123e4567-e89b-42d3-a456-426614174001',title:'Synthetic task',actionType:'internal',priority:'normal',originType:'manual',status:'not_started',dueHasTime:false,createdAt:'2026-12-25T00:00:00Z',updatedAt:'2026-12-25T00:00:00Z',createdBy:'fixture',version:1,links:[]};
let holdTask=false,holdRead=false,holdHealth=true;
window.taskRequests=0;
window.fetch=async(input,init)=>{
 const req=input instanceof Request?input:new Request(input,init);
 const url=new URL(req.url);
 if(url.pathname.includes('/tasks')&&req.method==='POST'){
  window.taskRequests++;
  if(holdTask)await new Promise(r=>{window.releaseTask=r});
  return Response.json(task,{status:201});
 }
 if(url.pathname.endsWith('/mail/accounts')){
  const scope=getActiveCacheScopeKey();
  if(holdHealth){holdHealth=false;await new Promise(r=>{window.releaseHealth=r});}
  const label=scope.includes('server-a')?'stale-a@example.test':'current-b@example.test';
  return Response.json({accounts:[{id:'a'.repeat(64),provider:'google',email:label,authStatus:'reauth_required'}]});
 }
 if(url.pathname.endsWith('/integrations/frankfurter'))return Response.json({error:'fixture_unavailable'},{status:503});
 if(url.pathname.endsWith('/unread-count')){
  if(holdRead)await new Promise(r=>{window.releaseRead=r});
  return Response.json({unreadCount:15});
 }
 throw Error('Unmocked request '+url.pathname);
};
const subscribe=(scope)=>{setActiveCacheScope(scope);notify.setScope(getMemoryCacheScope())};
subscribe(a);
window.retireRead=()=>{
 holdRead=true;window.readResult=null;
 void requestApi('mailUnreadCount',{query:{account:'a'.repeat(64)}})
  .then(()=>window.readResult='stale delivered',e=>window.readResult=e.name);
};
const draft={title:'Fixture only'};
function App(){
 const [open,setOpen]=useState(false);
 const [health,setHealth]=useState(false);
 useIntegrationHealthAlerts({active:health,isSuperAdmin:false,accountEmail:'alice@example.test'});
 useEffect(()=>{
  window.beginTask=(hold)=>{holdTask=hold;setOpen(true)};
  window.enableHealth=setHealth;
  window.switchServer=()=>subscribe(b);
  window.switchBack=()=>subscribe(a);
  window.closeTask=()=>setOpen(false);
  window.ready=true;
 },[]);
 return React.createElement(ThemeProvider,{attribute:'class'},React.createElement(React.Fragment,null,
 React.createElement(QuickTaskDialog,{open,onOpenChange:setOpen,draft,onSubmit:createTaskAndRefresh}),
 React.createElement(NotificationHost)));
}
createRoot(document.getElementById('root')).render(React.createElement(App));
</script></body></html>`;
try {
  await writeFile(path, fixture, { flag: 'wx' });
  vite = spawn(process.execPath, [resolve(root, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
    cwd: frontend, env: { ...process.env, GETRICH_VAULT_PROTOTYPE: '0' }, stdio: ['ignore','pipe','pipe']
  });
  for(const stream of [vite.stdout,vite.stderr])stream.on('data',x=>logs=(logs+x.toString()).slice(-3000));
  let ready=false;
  for(let i=0;i<100;i++){
    if(vite.exitCode!==null) break;
    try { const res=await fetch(origin+'/'+name,{signal:AbortSignal.timeout(500)}); if(res.ok && (await res.text()).includes(name)){ready=true;break;} } catch {}
    await wait(100);
  }
  assert.ok(ready,'isolated Vite did not start: '+logs);
  browser=await startIsolatedChromium({prefix:'getrich-session-scope-'});
  const {socket}=browser;let sequence=0;
  const call=(method,params={})=>new Promise((resolve,reject)=>{
    const id=++sequence;
    const signal=AbortSignal.timeout(12000);
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    const listener=({data})=>{const msg=JSON.parse(data);if(msg.id!==id)return;socket.removeEventListener('message',listener);msg.error?reject(Error(msg.error.message)):resolve(msg.result);};
    socket.addEventListener('message',listener,{signal});socket.send(JSON.stringify({id,method,params}));
  });
  const evaluate=async(expression)=>{
    const out=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
    if(out.exceptionDetails)throw Error(out.exceptionDetails.exception?.description??expression);
    return out.result.value;
  };
  const until=async(expression)=>{
    for(let i=0;i<180;i++){try{if(await evaluate(expression))return;}catch{}await wait(70);}
    throw Error('not observed: '+expression+' / '+JSON.stringify(await evaluate('document.body?.innerText')));
  };
  await call('Page.enable');await call('Network.enable');
  // Fixture APIs are mocked in-browser, not forwarded to any real backend.
  await call('Network.setBlockedURLs',{urls:[origin+'/api/*','https://*/*']});
  await call('Page.navigate',{url:origin+'/'+name});
  await until('window.ready===true');
  const click=(label)=>evaluate('Array.from(document.querySelectorAll("button")).find(b=>b.textContent.trim()==='+JSON.stringify(label)+').click()');
  await evaluate('window.retireRead()');
  await until('typeof window.releaseRead==="function"');
  await evaluate('window.switchServer();window.releaseRead()');
  await until('window.readResult==="AbortError"');
  console.info('Actual browser old request rejected after same-email different-server scope switch.');
  await evaluate('window.switchBack();window.enableHealth(true)');
  await until('typeof window.releaseHealth==="function"');
  await evaluate('window.switchServer();window.releaseHealth()');
  await until('document.body.innerText.includes("current-b@example.test")');
  assert.equal(await evaluate('document.body.innerText.includes("stale-a@example.test")'),false);
  const healthKeys=await evaluate('Object.keys(localStorage).filter(k=>k.startsWith("getrich-integration-alert:v2:"))');
  assert.equal(healthKeys.length,1);
  assert.match(healthKeys[0],/server-b\.example\.test/);
  await evaluate('window.enableHealth(false);window.switchBack()');
  assert.equal(await evaluate('Object.keys(localStorage).some(k=>k.startsWith("getrich-integration-alert:v2:"))'),false);
  console.info('Actual Gmail reauth alert uses authStatus; stale health response discarded, cooldown scoped and removed on retirement.');

  await evaluate('window.switchBack();window.beginTask(true)');
  await until('Array.from(document.querySelectorAll("button")).some(b=>b.textContent.trim()==="创建待办"&&!b.disabled)');
  await click('创建待办');await until('window.taskRequests===1&&typeof window.releaseTask==="function"');
  await evaluate('window.switchServer();window.releaseTask()');
  await until('Array.from(document.querySelectorAll("button")).some(b=>b.textContent.trim()==="创建待办"&&!b.disabled)');
  assert.equal(await evaluate('document.body.innerText.includes("已添加到待办任务")'),false,'late task result showed toast for a different server');
  await evaluate('window.closeTask()');await until('!Array.from(document.querySelectorAll("button")).some(b=>b.textContent.trim()==="创建待办")');
  await evaluate('window.beginTask(false)');await until('Array.from(document.querySelectorAll("button")).some(b=>b.textContent.trim()==="创建待办"&&!b.disabled)');
  await click('创建待办');await until('document.body.innerText.includes("已添加到待办任务")');
  assert.equal(await evaluate('window.taskRequests'),2);
  await click('查看详情');await until('location.pathname==="/app/tasks"&&new URLSearchParams(location.search).get("task")==="123e4567-e89b-42d3-a456-426614174000"');
  console.info('Actual QuickTaskDialog: stale scope suppresses toast, current success uses shared notification with working detail action.');
  await evaluate('(async()=>{const {notify}=await import("/src/components/common/notifications/notification-service.ts");window.testNotify=notify;notify.setScope("fixture-A");notify.info({dedupeKey:"same",title:"Scope A"})})()');
  await until('document.body.innerText.includes("Scope A")');
  await evaluate('window.testNotify.dismiss("same");window.testNotify.setScope("fixture-B");window.testNotify.info({dedupeKey:"same",title:"Scope B"})');
  await until('document.body.innerText.includes("Scope B")');
  await evaluate('window.testNotify.dismiss("same");window.testNotify.info({dedupeKey:"same",title:"Suppressed duplicate"})');
  await wait(150);
  assert.equal(await evaluate('document.body.innerText.includes("Suppressed duplicate")'),false);
  await evaluate('window.testNotify.setScope("");window.testNotify.info({scopeKey:"fixture-B",title:"Rejected stale"});window.testNotify.info({title:"Allowed prelogin system"})');
  await until('document.body.innerText.includes("Allowed prelogin system")');
  assert.equal(await evaluate('document.body.innerText.includes("Rejected stale")'),false);
  console.info('Notification dedupe retires scope, same-scope dedupe still works, old explicit scope rejected after logout and unscoped system notices accepted.');
}finally{
  await browser?.close();
  if(vite && vite.exitCode===null){vite.kill('SIGTERM');await Promise.race([new Promise(r=>vite.once('exit',r)),wait(2000)]);}
  await rm(path,{force:true});
}
