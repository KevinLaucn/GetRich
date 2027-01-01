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
import {integrationStatuses} from '/src/services/integrations/connection-state.ts';
window.refreshZernio=()=>integrationStatuses.refresh('zernio',{force:true});
import {requestApi,watchNotificationStream} from '/src/services/http-client.ts';
import {setActiveCacheScope,getMemoryCacheScope,getActiveCacheScopeKey,formatCacheScopeKey} from '/src/lib/query-client.ts';
const a={serverOrigin:'https://server-a.example.test',accountEmail:'alice@example.test',dataSource:'live'};
const b={serverOrigin:'https://server-b.example.test',accountEmail:'alice@example.test',dataSource:'live'};
const task={id:'123e4567-e89b-42d3-a456-426614174000',workspaceId:'123e4567-e89b-42d3-a456-426614174001',title:'Synthetic task',actionType:'internal',priority:'normal',originType:'manual',status:'not_started',dueHasTime:false,createdAt:'2026-12-25T00:00:00Z',updatedAt:'2026-12-25T00:00:00Z',createdBy:'fixture',version:1,links:[]};
let holdTask=false,holdRead=false,holdHealth=true;
window.healthChecks=0;
window.channelChecks=0;
window.channelBroken=true;
const connection={
 authGeneration:crypto.randomUUID(),configurationRevision:crypto.randomUUID(),workspaceId:crypto.randomUUID(),
 displayName:'Fixture',providerAccountId:'account',providerIntegrationRef:'provider',
 createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),
 capabilities:{archiveConversation:false,editMessage:false,fileAttachments:false,historyPagination:false,
 imageAttachments:false,initiateConversation:false,internalNotes:false,presence:false,readReceipts:false,
 replyWindowEnforced:false,textReply:false,unsendMessage:false}
};
window.authStatus='reauth_required';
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
  window.healthChecks++;
  const scope=getActiveCacheScopeKey();
  if(holdHealth){holdHealth=false;await new Promise(r=>{window.releaseHealth=r});}
  const label=scope.includes('server-a')?'stale-a@example.test':'current-b@example.test';
  return Response.json({accounts:[{id:'a'.repeat(64),provider:'google',email:label,authStatus:window.authStatus}]});
 }
 if(url.pathname.endsWith('/integrations/frankfurter'))return Response.json({error:'fixture_unavailable'},{status:503});
 if(url.pathname.endsWith('/integrations/zernio/status'))return Response.json({state:window.channelBroken?'rate_limited':'disabled'});
 if(url.pathname.endsWith('/chat/connections'))return Response.json({unavailableProviders:window.channelBroken?['meta']:[],connections:window.channelBroken?[
  {provider:'meta',channel:'facebook',authorizationState:'expired',enabled:true,connectionState:'disconnected'},
  {provider:'meta',channel:'instagram',authorizationState:'authorized',enabled:true,connectionState:'pending_verification'},
  {provider:'meta',channel:'whatsapp',authorizationState:'unavailable',enabled:true,connectionState:'disconnected'},
  {provider:'wechat_ilink',channel:'wechat',authorizationState:'expired',enabled:false,connectionState:'disabled'}
 ].map(c=>({...connection,...c,connectionId:crypto.randomUUID()})):[]});
 if(url.pathname.endsWith('/integrations/meta/threads/configuration')){
  window.channelChecks++;
  return Response.json({appId:'fixture',callbackUrl:'',hasAppSecret:true,enabled:true,needsReauthorization:window.channelBroken});
 }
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
 const [admin,setAdmin]=useState(false);
 const [preview,setPreview]=useState(true);
 useIntegrationHealthAlerts({active:health,isSuperAdmin:admin,accountEmail:'alice@example.test',preferences:{mailNotificationPreview:preview}});
 useEffect(()=>{
  window.beginTask=(hold)=>{holdTask=hold;setOpen(true)};
  window.enableHealth=setHealth;
  window.enableAdmin=setAdmin;
  window.hasAlert=id=>notify.has('integration-alert:'+id);
  window.setPreview=setPreview;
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
    throw Error('not observed: '+expression+' / '+JSON.stringify(await evaluate('({text:document.body?.innerText,healthChecks,channelChecks,focused:document.hasFocus(),keys:Object.keys(localStorage).filter(k=>k.startsWith("getrich-integration-alert:"))})')));
  };
  await call('Page.enable');await call('Network.enable');
  // A foreground window owns integration alerts. Headless Chrome starts unfocused.
  await call('Emulation.setFocusEmulationEnabled',{enabled:true});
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
  await evaluate('window.setPreview(false)');
  await until('document.body.innerText.includes("邮箱账户 需要重新授权") && !document.body.innerHTML.includes("current-b@example.test")');
  const checks=await evaluate('window.healthChecks');
  await evaluate(`window.realNow=Date.now;window.clockOffset=0;Date.now=()=>window.realNow()+window.clockOffset;
    window.nextPoll=()=>{window.clockOffset+=301000;window.dispatchEvent(new Event('focus'))};
    window.authStatus="connected";Object.defineProperty(document,'hasFocus',{configurable:true,value:()=>false});window.nextPoll()`);
  await wait(100);
  assert.equal(await evaluate('window.healthChecks'),checks);
  await evaluate('delete document.hasFocus;window.dispatchEvent(new Event("focus"))');
  await until('!document.querySelector("[data-event=authorizationExpired]")');
  assert.equal(await evaluate('window.healthChecks'),checks+1);
  await evaluate(`window.authStatus="reauth_required";localStorage.setItem(${JSON.stringify(healthKeys[0])},String(Date.now()+301000));window.nextPoll()`);
  await until('window.healthChecks==='+ (checks+2));
  await wait(200);
  assert.equal(await evaluate('!!document.querySelector("[data-event=authorizationExpired]")'),false);
  await evaluate('window.nextPoll()');
  await until('document.body.innerText.includes("邮箱账户 需要重新授权")');
  assert.equal(await evaluate('window.channelChecks'),0);
  await evaluate('window.authStatus="connected";window.enableAdmin(true)');
  await until('window.channelChecks===1 && hasAlert("meta-facebook") && hasAlert("threads")');
  assert.equal(await evaluate('hasAlert("meta-instagram")||hasAlert("meta-whatsapp")||hasAlert("wechat_ilink-wechat")||hasAlert("zernio")'),false);
  await evaluate('window.nextPoll();window.refreshZernio()');
  await until('window.channelChecks===2 && hasAlert("zernio")');
  await evaluate('window.channelBroken=false;window.nextPoll();window.refreshZernio()');
  await until('window.channelChecks===3 && !hasAlert("meta-facebook") && !hasAlert("threads") && !hasAlert("zernio")');
  console.info('Administrator-only channel failures, repeated rate limit and recovery verified. Pending and disabled channels stay quiet.');
  await evaluate('Date.now=window.realNow');
  console.info('Background checks deferred; focus, redaction, recovery and inherited cooldown expiry verified.');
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
  await call('Emulation.setDeviceMetricsOverride',{width:320,height:320,deviceScaleFactor:1,mobile:false});
  await evaluate(`testNotify.setScope("compact");
    testNotify.success({title:"已归档",id:"archive"});
    testNotify.info({id:"undo",event:"mailSending",title:"等待发送",undoUntil:Date.now()+5000,
      action:{label:"撤销发送",onClick(){window.undoClicked=true}}});
    testNotify.progress({id:"sync",event:"syncRunning",progress:64,title:"正在同步",onDismiss(){window.hidden=true}});
    testNotify.info({id:"new",event:"mailReceived",title:"private@example.test",duration:400});
    testNotify.error({id:"failed",event:"mailSendFailed",title:"邮件发送失败",description:"测试详情。".repeat(50),
      action:{label:"查看原因",onClick(){window.failureClicked=true}}})`);
  await until('!testNotify.has("new") && !!document.querySelector("[data-event=mailSendFailed]")');
  assert.equal(await evaluate('window.hidden===true'),false);
  await until(`document.querySelector('[data-event=mailSending]').getBoundingClientRect().bottom <
    document.querySelector('[data-event=mailSendFailed]').getBoundingClientRect().top`);
  for (const event of ['mailSending','mailSendFailed']) {
    const button = `document.querySelector('[data-event=${event}] .workspace-notification__action')`;
    const point = await evaluate(`(() => {
      const button=${button},rect=button.getBoundingClientRect();
      const x=rect.x+rect.width/2,y=rect.y+rect.height/2;
      return {x,y,reachable:button.contains(document.elementFromPoint(x,y))};
    })()`);
    assert.ok(point.reachable, event+' action must be exposed in a short window');
    for (const type of ['mousePressed','mouseReleased']) {
      await call('Input.dispatchMouseEvent',{type,x:point.x,y:point.y,button:'left',clickCount:1});
    }
  }
  await until('window.undoClicked && window.failureClicked && !!document.querySelector("[data-event=syncRunning]")');
  await evaluate('document.querySelector("[data-event=syncRunning] .workspace-notification__close").click()');
  await until('window.hidden===true');
  assert.equal(await evaluate('document.body.innerText.includes("private@example.test")'),false);
  await evaluate(`for(let i=0;i<4;i++)testNotify.info({id:"s"+i,event:"mailReceived",title:"private@example.test"})`);
  await until('document.body.innerText.includes("private@example.test")');
  await evaluate('testNotify.dismissWhere(item=>item.event==="mailReceived")');
  await until('!document.body.innerHTML.includes("private@example.test")');
  await call('Emulation.clearDeviceMetricsOverride');
  await wait(400);
  assert.equal(await evaluate('document.body.innerHTML.includes("private@example.test")'),false);
  console.info('Compact viewport kept undo and failure actions accessible. Dismissed progress and private queue did not resurface.');
}finally{
  await browser?.close();
  if(vite && vite.exitCode===null){vite.kill('SIGTERM');await Promise.race([new Promise(r=>vite.once('exit',r)),wait(2000)]);}
  await rm(path,{force:true});
}
