import assert from 'node:assert/strict';
import test from 'node:test';
import { requestApi, requestGeneratedOperation, subscribeAccountSessionRejected, watchNotificationStream } from '../../app/frontend/src/services/http-client.ts';
import { setActiveCacheScope, resetPersistentCacheScopeForTests, clearSessionQueryCache, getUiViewState, setUiViewState } from '../../app/frontend/src/lib/query-client.ts';
import { setActiveDesktopServer } from '../../app/frontend/src/lib/platform/index.ts';

const a={serverOrigin:'https://a.example',accountEmail:'alice@example.com',dataSource:'live'};
const b={serverOrigin:'https://b.example',accountEmail:'bob@example.com',dataSource:'live'};
const mailbox='a'.repeat(64);
function storage(){const map=new Map();return {get length(){return map.size},key:i=>[...map.keys()][i]??null,getItem:k=>map.get(k)??null,setItem:(k,v)=>map.set(k,String(v)),removeItem:k=>map.delete(k)};}
function reset(t){resetPersistentCacheScopeForTests();t.after(resetPersistentCacheScopeForTests);}
function deferred(){let resolve;const promise=new Promise(r=>{resolve=r});return {promise,resolve};}

test('old successful result, stale 401 and explicit abort cannot cross requestApi identity',async(t)=>{
 reset(t);
 setActiveCacheScope(a);
 let eventCount=0;const unsubscribe=subscribeAccountSessionRejected(()=>{eventCount++});t.after(unsubscribe);
 for (const status of [200,401]) {
  const entered=deferred(),finished=deferred();
  t.mock.method(globalThis,'fetch',async()=>{entered.resolve();await finished.promise;return status===401?Response.json({error:'login_required'},{status}):Response.json({unreadCount:7});});
  const request=requestApi(status===401?'preferencesRead':'mailUnreadCount',{...(status===200?{query:{account:mailbox}}:{})});
  await entered.promise;
  setActiveCacheScope(b);finished.resolve();
  await assert.rejects(request,{name:'AbortError'});
  setActiveCacheScope(a);
  t.mock.restoreAll();
 }
 assert.equal(eventCount,0);
 const controller=new AbortController();controller.abort();
 const mock=t.mock.method(globalThis,'fetch',async()=>Response.json({unreadCount:5}));
 await assert.rejects(requestApi('mailUnreadCount',{query:{account:mailbox},signal:controller.signal}),{name:'AbortError'});
 assert.equal(mock.mock.calls.length,0);
});

test('IPC cannot cancel native read but stale server response is discarded before return (old and generated)',async(t)=>{
 reset(t);const oldStorage=globalThis.localStorage;const prevTauri=globalThis.__TAURI_INTERNALS__;
 globalThis.localStorage=storage();t.after(()=>{globalThis.localStorage=oldStorage;globalThis.__TAURI_INTERNALS__=prevTauri});
 for (const run of [()=>requestApi('mailUnreadCount',{query:{account:mailbox}}),()=>requestGeneratedOperation('mailAccounts')]) {
  setActiveCacheScope(a);setActiveDesktopServer(a.serverOrigin);
  const entered=deferred(),finished=deferred();
  let called;
  globalThis.__TAURI_INTERNALS__={invoke:async(command,args)=>{assert.equal(command,'desktop_http_request');called=args;entered.resolve();await finished.promise;return {status:200,headers:{'content-type':'application/json'},body:JSON.stringify(args.request.path.includes('unread-count')?{unreadCount:5}:{accounts:[]})}}};
  const request=run();await entered.promise;assert.equal(called.serverUrl,a.serverOrigin);
  setActiveDesktopServer(b.serverOrigin);setActiveCacheScope(b);finished.resolve();
  await assert.rejects(request,{name:'AbortError'});
 }
});

test('foreground event source closes on session retirement and rejects queued old events',async(t)=>{
 reset(t);setActiveCacheScope(a);
 const oldSource=globalThis.EventSource;const oldLocation=globalThis.location;
 class FakeSource extends EventTarget{constructor(url){super();this.url=url;this.closed=false;FakeSource.instance=this;}close(){this.closed=true;}}
 globalThis.EventSource=FakeSource;globalThis.location={origin:a.serverOrigin};
 t.after(()=>{globalThis.EventSource=oldSource;globalThis.location=oldLocation});
 const events=[];const stop=watchNotificationStream(e=>events.push(e));t.after(stop);
 const event={receipt:'123e4567-e89b-42d3-a456-426614174000',id:'id',title:'fixture',subtitle:'fixture',description:'fixture',account:'fixture',path:'/app/mail'};
 const old=FakeSource.instance;
 old.dispatchEvent(new MessageEvent('mail',{data:JSON.stringify(event)}));
 assert.equal(events.length,1);
 setActiveCacheScope(b);
 old.dispatchEvent(new MessageEvent('mail',{data:JSON.stringify(event)}));
 assert.equal(old.closed,true);
 assert.equal(events.length,1);
 assert.equal(old.url,'https://a.example/api/account/mail-push/foreground');
});

test('retiring scope removes transient notification records but preserves user drafts and formal data',t=>{
 reset(t);const oldLocal=globalThis.localStorage,oldSession=globalThis.sessionStorage;globalThis.localStorage=storage();globalThis.sessionStorage=storage();t.after(()=>{globalThis.localStorage=oldLocal;globalThis.sessionStorage=oldSession});
 const scopeA='https://a.example::alice@example.com::live',scopeB='https://b.example::bob@example.com::live';
 const seen=x=>'getrich-notified:v3:'+JSON.stringify([x,'mailbox']);
 const observed=x=>'getrich-mail-sync-observed:v2:'+JSON.stringify([x,'mailbox']);
 const legacy='getrich-integration-alert:alice@example.com:mail:error';
 setActiveCacheScope(a);
 localStorage.setItem(seen(scopeA),'["old"]');localStorage.setItem(seen(scopeB),'["new"]');localStorage.setItem(legacy,'123');
 sessionStorage.setItem(observed(scopeA),'{}');sessionStorage.setItem(observed(scopeB),'{}');
 localStorage.setItem('fcj-mail-drafts:alice@example.com','fixture-draft');localStorage.setItem('fcj-crm:alice@example.com','fixture-crm');
 setActiveCacheScope(b);
 assert.equal(localStorage.getItem(seen(scopeA)),null);
 assert.equal(sessionStorage.getItem(observed(scopeA)),null);
 assert.equal(localStorage.getItem(legacy),null);
 assert.equal(localStorage.getItem(seen(scopeB)),'["new"]');
 assert.equal(sessionStorage.getItem(observed(scopeB)),'{}');
 clearSessionQueryCache(false,true);
 assert.equal(localStorage.getItem(seen(scopeB)),null);
 assert.equal(sessionStorage.getItem(observed(scopeB)),null);
 assert.equal(localStorage.getItem('fcj-mail-drafts:alice@example.com'),'fixture-draft');
 assert.equal(localStorage.getItem('fcj-crm:alice@example.com'),'fixture-crm');
});

test('view-state LRU is bounded and frequently read entries survive eviction',t=>{
 reset(t);setActiveCacheScope(a);
 for (let i=0;i<200;i++) setUiViewState('key'+i,i);
 assert.equal(getUiViewState('key0',-1),0);
 setUiViewState('new',200);
 assert.equal(getUiViewState('key1',-1),-1);
 assert.equal(getUiViewState('key0',-1),0);
});

test('context panel UI preferences are isolated by server, owner, mode and survive logout', async(t)=>{
 const {readContextPanelPreferences,writeContextPanelPreferences,contextPanelPreferenceKey}=await import('../../app/frontend/src/components/common/context-panel/context-panel-preferences.ts');
 reset(t);const old=globalThis.localStorage;globalThis.localStorage=storage();t.after(()=>{globalThis.localStorage=old});
 const scopeA='https://a.example::alice@example.com::live',scopeB='https://b.example::alice@example.com::live',demo='https://a.example::alice@example.com::example';
 localStorage.setItem('getrich.contextPanel.prefs',JSON.stringify({open:true,width:380,activeToolsByModule:{mail:'private'}}));
 assert.deepEqual(readContextPanelPreferences(scopeA),{open:false,width:380,activeToolsByModule:{}});
 writeContextPanelPreferences(scopeA,{open:true,width:400,activeToolsByModule:{mail:'info'}});
 assert.equal(localStorage.getItem('getrich.contextPanel.prefs'),null);
 assert.deepEqual(readContextPanelPreferences(scopeB),{open:false,width:320,activeToolsByModule:{}});
 assert.deepEqual(readContextPanelPreferences(demo),{open:false,width:320,activeToolsByModule:{}});
 setActiveCacheScope(a);clearSessionQueryCache(false,true);
 assert.equal(readContextPanelPreferences(scopeA).activeToolsByModule.mail,'info');
 assert.ok(localStorage.getItem(contextPanelPreferenceKey(scopeA)));
});

test('binary read and SSE body are retired even after response headers were returned',async(t)=>{
 reset(t);setActiveCacheScope(a);
 const chunks=new ReadableStream({start(controller){controller.enqueue(new Uint8Array([1,2,3]));}});
 t.mock.method(globalThis,'fetch',async()=>new Response(chunks,{headers:{'content-type':'application/octet-stream'}}));
 const {response}=await requestApi('mailRawMessage',{query:{account:mailbox,thread:'b'.repeat(64),message:'c'.repeat(64)}});
 const reader=response.body.getReader();
 assert.deepEqual([...((await reader.read()).value)],[1,2,3]);
 const pending=reader.read();
 setActiveCacheScope(b);
 await assert.rejects(pending,{name:'AbortError'});
});

test('authenticated bootstrap retains this identity recovery metadata, prunes other sessionStorage and plaintext legacy',t=>{
 reset(t);const old=globalThis.sessionStorage;globalThis.sessionStorage=storage();t.after(()=>{globalThis.sessionStorage=old});
 const key=(scope)=>'getrich:chat-reply-attempt:v2:'+JSON.stringify([scope,'mailbox','thread']);
 const current='https://a.example::alice@example.com::live',other='https://b.example::bob@example.com::live';
 sessionStorage.setItem(key(current),'{"key":"uuid"}');
 sessionStorage.setItem(key(other),'{"key":"other"}');
 sessionStorage.setItem('getrich:chat-reply-attempt:mailbox:thread','{"text":"legacy"}');
 setActiveCacheScope(a);
 assert.equal(sessionStorage.getItem(key(current)),'{"key":"uuid"}');
 assert.equal(sessionStorage.getItem(key(other)),null);
 assert.equal(sessionStorage.getItem('getrich:chat-reply-attempt:mailbox:thread'),null);
});

test('desktop mutation retired while serializing body never crosses into the next native session',async(t)=>{
 reset(t);setActiveCacheScope(a);
 const oldStorage=globalThis.localStorage;const oldTauri=globalThis.__TAURI_INTERNALS__;
 globalThis.localStorage=storage();setActiveDesktopServer(a.serverOrigin);
 t.after(()=>{globalThis.localStorage=oldStorage;globalThis.__TAURI_INTERNALS__=oldTauri;});
 let sends=0;globalThis.__TAURI_INTERNALS__={invoke:async()=>{sends++;return {status:401,headers:{},body:'{"error":"login_required"}'}}};
 const entered=deferred(),finished=deferred(),readText=Request.prototype.text;
 t.mock.method(Request.prototype,'text',async function(){entered.resolve();await finished.promise;return readText.call(this)});
 const request=requestApi('preferencesUpdate',{payload:{mailNotificationsEnabled:false}});
 await entered.promise;setActiveDesktopServer(b.serverOrigin);setActiveCacheScope(b);finished.resolve();
 await assert.rejects(request,{name:'AbortError'});assert.equal(sends,0);
});
