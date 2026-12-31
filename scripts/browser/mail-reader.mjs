import { startIsolatedChromium } from './isolated-chromium.mjs';
import { assertCenteredContent, assertContextPanelHeader } from './workspace-content-layout.mjs';
import { createServer, request } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

let origin = new URL(process.env.GETRICH_PREVIEW_URL || 'http://localhost:4178');
assert.ok(['localhost', '127.0.0.1'].includes(origin.hostname), 'Use an isolated loopback preview');
const readerCsp = process.argv.includes('--reader-csp');
const starOnly = process.argv.includes('--star-only');
const coldReplyLayout = process.argv.includes('--reply-layout-cold');
const replyLayout = process.argv.includes('--reply-layout-only') || coldReplyLayout;
const sendAsAliases = process.argv.includes('--send-as-aliases-only');
const scheduledSend = process.argv.includes('--scheduled-send-only');
const loseScheduledResponse = scheduledSend && process.argv.includes('--scheduled-response-loss');
const narrowReplyLayout = process.argv.includes('--reply-layout-narrow');
const longMailFold = process.argv.includes('--long-mail-fold');
const foldTruncated = process.argv.includes('--fold-truncated');
const foldShort = process.argv.includes('--fold-short');
const contactAvatarsOnly = process.argv.includes('--contact-avatars-only');
const exportOnly = process.argv.includes('--mail-export-only');
let cspServer;
let cspDocuments = 0;
if (readerCsp) {
  const preview = origin;
  // Actual HTTP header, not a DevTools-injected policy or meta tag.
  const policy = "default-src 'self'; img-src 'self' data: blob: https:; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
  cspServer = createServer((req, res) => {
    const target = new URL(preview);
    target.pathname = new URL(req.url, preview).pathname;
    const upstream = request(target, (response) => {
      const headers = { ...response.headers };
      if (headers['content-type']?.startsWith('text/html')) {
        headers['content-security-policy'] = policy;
        cspDocuments++;
      }
      res.writeHead(response.statusCode, headers);
      response.pipe(res);
    });
    upstream.on('error', () => res.writeHead(502).end());
    upstream.end();
  });
  await new Promise((resolve, reject) => cspServer.once('error', reject).listen(0, '127.0.0.1', resolve));
  origin = new URL('http://127.0.0.1:' + cspServer.address().port);
}
let browser;
regression: try {
  browser = await startIsolatedChromium({ prefix: 'getrich-mail-reader-' });
  const ws = browser.socket;
  let id = 0;
  const cdpTimeoutMs = Number(process.env.GETRICH_BROWSER_CDP_TIMEOUT_MS ?? 30_000);
  const listeners = new Set();
  const pending = new Map();
  let lastCommand = '';
  const failPending = (reason) => {
    for (const reject of [...pending.values()]) reject(Error(reason));
  };
  ws.addEventListener('close', () => failPending(`CDP WebSocket closed (last: ${lastCommand})`));
  ws.addEventListener('error', () => failPending(`CDP WebSocket error (last: ${lastCommand})`));
  ws.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data);
    for (const fn of listeners) fn(msg);
  });
  const call = (method, params = {}) =>
    new Promise((ok, fail) => {
      const seq = ++id;
      const detail = method === 'Runtime.evaluate'
        ? String(params.expression ?? '').slice(0, 140)
        : method === 'Page.navigate' ? String(params.url ?? '') : '';
      lastCommand = `#${seq} ${method}${detail ? ` ${detail}` : ''}`;
      const cleanup = () => {
        clearTimeout(timer);
        listeners.delete(read);
        pending.delete(seq);
      };
      const reject = (error) => { cleanup(); fail(error); };
      const read = (msg) => {
        if (msg.id !== seq) return;
        cleanup();
        if (msg.error) fail(Object.assign(new Error(msg.error.message ?? 'CDP error'), msg.error));
        else ok(msg.result);
      };
      const timer = setTimeout(
        () => reject(Error(`CDP #${seq} ${method} timed out after ${cdpTimeoutMs}ms: ${detail}`)),
        cdpTimeoutMs,
      );
      listeners.add(read);
      pending.set(seq, reject);
      try { ws.send(JSON.stringify({ id: seq, method, params })); }
      catch (error) { reject(error); }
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
    width: narrowReplyLayout ? 375 : 2300,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  // Every API response is synthetic. CDN requests are blocked even when images are enabled.
  const replyFixture = process.argv.some((arg) =>
    ['--signature-only', '--quotes-only', '--translation-only'].includes(arg),
  )
    ? '<blockquote id="editorial-quote">Current editorial quote</blockquote><div class="gmail_quote"><blockquote type="cite">Historical quote fixture<script>throw Error("Unsafe fixture")</script><a href="javascript:alert(1)">Unsafe link</a></blockquote></div>'
    : '';
  const bodyBeforeMedia = process.argv.includes('--body-before-media');
  const readerImagePolicy = process.argv.includes('--reader-image-policy') || bodyBeforeMedia;
  const extraCidIds = readerImagePolicy ? Array.from({ length: 7 }, (_, i) => `extra+${i}@fixture.test`) : [];
  const progressiveImageFixture = extraCidIds.map((cid, i) =>
    `<img src="CID:${encodeURIComponent(cid)}" alt="inline-extra-${i}">`,
  ).join('');
  const historyImageFixture = readerImagePolicy
    ? '<blockquote type="cite">Earlier customer message<img alt="history-fixture" src="https://cdn.getrich-check.com/history.png"><img alt="inline-history" src="cid:quoted@fixture.test"></blockquote>'
    : '';
  const accountId = 'a'.repeat(64);
  const threadId = '00000000-0000-4000-8000-000000000001';
  const trackingAudit = process.argv.includes('--tracking-only');
  const trackingDesktop = trackingAudit && process.argv.includes('--desktop');
  const scheduledDesktop = scheduledSend && process.argv.includes('--desktop');
  const messageId = trackingAudit ? '676574726963682d6172636869766501' + 'c'.repeat(32) : 'c'.repeat(64);
  const earlierMessage = '676574726963682d6172636869766501' + 'b'.repeat(32);
  if (trackingAudit) await call('Emulation.setTimezoneOverride', {timezoneId:'Asia/Shanghai'});
  if (scheduledSend) await call('Emulation.setTimezoneOverride', {timezoneId:'UTC'});
  const attachmentId = 'd'.repeat(64);
  const replyReconcile = process.argv.includes('--reply-reconcile-only');
  const optimisticSent = process.argv.includes('--sent-optimistic-only');
  const deliveredThread = '00000000-0000-4000-8000-000000000055';
  const threadHeaderAudit = process.argv.includes('--thread-header-only');
  const archivedReplyId = '676574726963682d6172636869766501' + '1'.repeat(32);
  const longMotionFixture = (process.argv.includes('--thread-motion-only') || (longMailFold && !foldShort))
    ? Array.from({ length: longMailFold ? 90 : 31 }, (_, index) => `<p>第 ${index + 1} 段：样品审核，纸张规格、色差和工期确认。Please compare paper finish and ink before confirming this proof.</p>`).join('')
    : '';
  const stableLogoHeight = process.argv.includes('--thread-motion-only') ? ' height="144"' : '';
  const plainTranslation = process.argv.includes('--plain-translation-layout-only');
  const plainFixture = 'First line\n\nSee https://example.test/proof then reply\n--\nSignature &amp; company';
  const plainTranslated = JSON.stringify({v:2,nodes:['第一行','查看','https://example.test/proof','然后回复','签名及公司'].map((text,i)=>({id:'n'+i,text}))});
  const markup = plainTranslation ? plainFixture : `<html><head><title>Fixture document title only</title><style>
 .hero > td {background-color: #f1ede5; font-size:24px; padding: 17px}
 .hero td {background-image:url(https://cdn.getrich-check.com/css-probe.png)}
 :host {display:none}
 @media (max-width: 600px) {.hero td {font-size:18px}}
 </style></head><body>${readerCsp ? '<div id="mail-preheader" style="height:0;font-size:0;display:none">Inbox preview only</div>' : ''}<table width="100%"><tr><td align="center" style="display:block"><table class="letter" width="100%" style="max-width:600px;${readerCsp ? 'background:#fff;border:1px solid #e0e0e0;' : ''}" cellspacing="0" cellpadding="12"><tbody><tr class="hero"><td colspan="2" style="color:#1a73e8;text-align:center">Shine by design</td></tr></tbody></table></td></tr></table><img alt="hero" src="https://cdn.getrich-check.com/hero.png"><img src="cid:logo@example.test" width="144"${stableLogoHeight} alt="Logo"><img width="1" height="1" src="https://cdn.getrich-check.com/beacon.png"><img alt="own-pixel" src="https://app.getrich-check.com/mail-open/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png"><hr><p>Full content</p>${readerCsp ? '<img alt="legacy-footer" width="16" height="16" src="http://cdn.getrich-check.com/legacy-footer.png"><img width="1" height="1" src="http://cdn.getrich-check.com/legacy-pixel.png"><img alt="legacy-port" src="http://cdn.getrich-check.com:8080/legacy-port.png">' : ''}${longMotionFixture}${replyFixture}${progressiveImageFixture}${historyImageFixture}</body></html>`;
  await call('Page.addScriptToEvaluateOnNewDocument', {
    source: `{
 const email='unread-qa@example.test';
 const account=${JSON.stringify(accountId)};
 const recovering = ${trackingDesktop} && sessionStorage.getItem('review-sqlite')==='yes';
 const thread=recovering?'00000000-0000-4000-8000-000000000077':${JSON.stringify(threadId)};
 const message=recovering?'676574726963682d6172636869766501'+'7'.repeat(32):${JSON.stringify(messageId)};
 const attachment=${JSON.stringify(attachmentId)};
 const picture='e'.repeat(64);
 const vector='f'.repeat(64);
 const attachmentAudit=${process.argv.includes('--attachments-only')};
 const svgFixture='<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" fill="blue"/></svg>';
 window.attachmentLimits=[];
 sessionStorage.setItem('fcj-demo-session-v1',JSON.stringify({email}));
 if (${plainTranslation}) {
   sessionStorage.setItem('reader-translation-preferences', JSON.stringify({enabled:true,mode:'manual',provider:'google',targetLanguage:'zh-CN'}));
   sessionStorage.setItem('reader-translation-state', JSON.stringify({status:'ready',translatedText:${JSON.stringify(plainTranslated)}}));
 }

 const key='fcj-account-profile:'+email;
 if(!localStorage.getItem(key)) localStorage.setItem(key,JSON.stringify({dataSource:'live'}));
 if (${scheduledSend}) localStorage.setItem(key, JSON.stringify({dataSource:'live',timeZone:'Asia/Shanghai',timeFormat:'12h'}));
 window.attachmentRequests=0;
 window.designThumbnailRequests=[];
 window.legacyImageWrites=[];
 if (${readerCsp}) {
   const imageSrc=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,'src');
   Object.defineProperty(HTMLImageElement.prototype,'src',{...imageSrc,set(src){
     if (String(src).includes('/legacy-')) window.legacyImageWrites.push(src);
     imageSrc.set.call(this,src);
   }});
 }
 window.cidRequests=[];
 window.releaseFixtureImage=Object.create(null);
 window.textReadyForCid=[];
 window.translationRequests=[];
 window.mailBodyReads=0;
 window.composeReads=0;
 window.signatureSends=[];
 if (${scheduledDesktop} && window.name==='scheduled-peer') window.BroadcastChannel=undefined;
 window.threadActions=[];
 window.receiptReads=[];
 window.claims=[];
 window.pageReads=0;
 window.receipts={};
 if (${trackingAudit}) document.hasFocus=()=>true;
 if (${trackingDesktop || scheduledDesktop}) {
   const server='https://tracking.example.test';
   window.trackingBridgeReads=0;
   window.scheduledBridgeCalls=[];
   window.__TAURI_INTERNALS__ = {invoke:async (cmd,args)=>{
     if(cmd==='desktop_bootstrap_state') return {activeServer:server,activeAccount:[server,email]};
     if(cmd==='desktop_restore_session') return true;
     if(cmd==='desktop_update_status') return {state:'idle',currentVersion:'0.0.0-fixture'};
     if(cmd==='desktop_sync_status') return {phase:'completed',syncedThreads:0};
     if(cmd==='desktop_mail_thread_local' && recovering) {
       window.localThreadRead=true;
       return {source:'sqlite',messages:[{id:message,originalThreadId:thread,subject:'SQLite receipt review',
         snippet:'Offline',unread:false,from:[{name:'Fixture',email:'first@example.test'}],
         to:[{name:'Contact',email:'recipient@example.test'}],cc:[],timestamp:1800000000,
         body:'',bodyMissing:true,sent:true,files:[],attachments:[],inlineIds:[]}],nextCursor:null};
     }
     if(cmd==='desktop_http_request'){
       if(args.serverUrl!==server) throw Error('Unexpected desktop server');
       const {path,method,headers,body}=args.request;
       if (path.startsWith('/api/mail/thread?') && recovering) {
         return {status:503,body:JSON.stringify({error:'storage_error'}),headers:{'content-type':'application/json'}};
       }
       if (path.startsWith('/api/mail/tracking?')) window.trackingBridgeReads++;
       if (path.startsWith('/api/mail/send?') || path.startsWith('/api/mail/scheduled?')) {
         window.scheduledBridgeCalls.push(method+' '+path.split('?')[0]);
       }
       const response=await window.fetch(new Request(new URL(path,location.origin),{method,headers,body}));
       return {status:response.status,body:await response.text(),headers:Object.fromEntries(response.headers)};
     }
     return null;
   }};
 }
 window.mailReadChecks=[];
 const clickAnchor=HTMLAnchorElement.prototype.click;
 HTMLAnchorElement.prototype.click=function() {
   if (this.download && this.href.startsWith('blob:')) { window.savedAttachment=this.download; window.savedAttachmentUrl=this.href; return; }
   return clickAnchor.apply(this,arguments);
 };
 const native=window.fetch;
 window.fetch=async (uri,init) => {
   const method=init?.method ?? (uri instanceof Request ? uri.method : 'GET');
   if (${process.argv.includes('--reader-image-policy')} && /\\/mail\\/(thread|message)$/.test(new URL(uri instanceof Request ? uri.url : uri,location.origin).pathname)) {
     const headers = new Headers(init?.headers ?? (uri instanceof Request ? uri.headers : undefined));
     if (headers.get('x-getrich-mail-sent') !== '1') throw Error('Reader did not opt in to Sent metadata');
   }

   const readPayload=async () => init?.body ? JSON.parse(init.body) : uri.clone().json();
   const u=new URL(uri instanceof Request ? uri.url : uri,location.origin);
   if (${trackingAudit}) {
     if (u.pathname==='/api/account/notifications/wait') return new Promise(resolve=>{
       window.offerOpen=()=>resolve(Response.json({event:{
         id:'a'.repeat(32),receipt:'d097d005-b3b3-4416-8eed-d1b27d1c683c',kind:'mail_new',mailNotice:'opened',
         workspaceScope:'local-preview',recipient:'local-preview:'+email,sourceAccountId:account,
         createdAt:new Date().toISOString(),previewRedacted:false,title:'Fixture open',description:'Receipt',
         target:{type:'mail_thread',threadId:thread},path:'/app/mail?thread='+thread
       }}));
     });
     if (u.pathname==='/api/account/notifications/claim') {
       window.claims.push(await readPayload());
       return Response.json({accepted:false});
     }
     if (u.pathname==='/api/mail/inbox' || u.pathname==='/api/mail/thread') window.pageReads++;
     if (u.pathname==='/api/mail/tracking') {
       window.receiptReads.push([u.searchParams.get('account'),u.searchParams.get('refs')]);
       const ids=u.searchParams.get('refs').split(',');
       if (recovering && !window.reconnected) return Response.json({error:'storage_error'},{status:503});
       return Response.json({opened:Object.fromEntries(ids.filter(id=>window.receipts[id]).map(id=>[id,window.receipts[id]])),
         pending:ids.filter(id=>!window.receipts[id])});
     }
   }
   if (${process.argv.includes('--crm-link-on-demand')} && u.pathname.startsWith('/api/account/')) {
     const targetId = '00000000-0000-4000-8000-000000000099';
     const when='2026-01-01T12:00:00Z';
     const connections=['instagram','facebook'].map((channel,index)=>({
       connectionId:'00000000-0000-4000-8000-00000000000'+(index+3),provider:'meta',channel,displayName:'Studio '+channel,
       workspaceId:'00000000-0000-4000-8000-000000000010',providerAccountId:channel,providerIntegrationRef:'meta_'+channel,
       authGeneration:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',configurationRevision:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       enabled:true,authorizationState:'authorized',connectionState:'connected',createdAt:when,updatedAt:when,
       capabilities:{textReply:true,historyPagination:true,archiveConversation:false,editMessage:false,fileAttachments:false,
         imageAttachments:false,initiateConversation:false,internalNotes:false,presence:false,readReceipts:false,
         replyWindowEnforced:true,unsendMessage:false}
     }));
     if(u.pathname.endsWith('/chat/connections')) {
       window.connectionReads=(window.connectionReads||0)+1;
       return Response.json({connections});
     }
     if(u.pathname.endsWith('/chat/connections/conversations')) {
       const {connectionId}=await readPayload();
       const {channel}=connections.find(c=>c.connectionId===connectionId);
       return Response.json({items:[{connectionId,provider:'meta',channel,externalAccountId:channel,externalThreadKey:'peer',
         participantId:'peer',participantName:'Studio',participantUsername:channel+'.studio',archived:false,
         lastMessagePreview:'打样 '+channel,unreadCount:0,updatedAt:when}],hasMore:false});
     }
     if(u.pathname.endsWith('/chat/connections/messages')) return Response.json({items:[],hasMore:false});
     if(u.pathname.endsWith('/identities/resolve')) return Response.json({matches:[]});
     const record=window.crmLinked && {id:targetId,type:'contact',name:'ChnPrint Studio',isChannelProfile:true,status:'联系人',
       starred:false,createdAt:when,updatedAt:when,identities:[window.crmLinked.anchor,...window.crmLinked.add].map((i,n)=>({
         ...i,id:'identity-'+n,contactId:targetId,isPrimary:!n,linkSource:n?'chat':'mail',identityScope:i.identityScope||'',
         integrationAccountId:i.integrationAccountId||'',createdAt:when,updatedAt:when}))};
     if (u.pathname.endsWith('/identities/lookup')) {
       const channel=u.searchParams.get('channel');
       if(channel==='email' ? u.searchParams.get('value')!=='sender@example.test' :
         !record?.identities.some(i=>i.channel===channel && i.identityScope===u.searchParams.get('identityScope') &&
           i.integrationAccountId===u.searchParams.get('integrationAccountId') && i.externalValue===u.searchParams.get('value')))
         throw Error('wrong identity scope');
       window.crmIdentityReads = (window.crmIdentityReads || 0) + 1;
       return Response.json({hasConflict:false,matches:[],...(record ? {record,exactContactId:targetId} : {})});
     }
     if (u.pathname.endsWith('/snapshot')) window.crmSnapshotReads = (window.crmSnapshotReads || 0) + 1;
     if (u.pathname.endsWith('/crm/mail/participants')) {
       if (!window.releaseCrmDirectory) await new Promise(resolve=>{window.releaseCrmDirectory=resolve;});
       return Response.json({items:[{name:'其他联系人',email:'other@example.test'}]});
     }
     if (u.pathname.endsWith('/crm/identities/link') && method === 'POST') {
       if (!window.crmConflict) {
         window.crmConflict = true;
         return Response.json({error:'identity_conflict'},{status:409});
       }
       window.crmLinked = await readPayload();
       return Response.json({contactId:targetId});
     }
     if (u.pathname.endsWith('/records/contact/'+targetId)) return Response.json({
       record,companyContacts:[],fileCount:0,mailCount:1,pendingTaskCount:0,recentCommunications:[],recentTasks:[],
     });
     if (u.pathname.endsWith('/crm/mail/threads') || u.pathname.endsWith('/records/contact/'+targetId+'/mail')) {
       return Response.json({threads:[{accountId:account,thread:{id:thread,subject:'确认纸张',snippet:'',participants:[],
         timestamp:1700000000,unread:false,starred:false,count:1,hasAttachments:false}}],totalCount:1});
     }
   }
   if(u.pathname==='/api/account/session') return Promise.resolve(Response.json({email,isSuperAdmin:${process.argv.includes('--translation-only') || process.argv.includes('--crm-link-on-demand')}}));
   if(u.pathname==='/api/account/mail-translation/preferences') {
     if(method==='PUT') {
       if(window.translationPreferenceFailure) return Response.json({error:'storage_error'},{status:503});
       const next=await readPayload();
       if(window.holdTranslationPreference) {
         const signal=init?.signal ?? uri.signal;
         window.translationPreferenceAborted=false;
         signal?.addEventListener('abort', () => { window.translationPreferenceAborted=true; }, {once:true});
         await new Promise(resolve => { window.releaseTranslationPreference=resolve; });
       }
       sessionStorage.setItem('reader-translation-preferences', JSON.stringify(next));
       window.savedTranslationPreferences=next;
       return Response.json(next);
     }
     return Response.json(JSON.parse(sessionStorage.getItem('reader-translation-preferences') || '{}').mode
       ? JSON.parse(sessionStorage.getItem('reader-translation-preferences'))
       : {enabled:false,mode:'manual',provider:'google',targetLanguage:'zh-CN'});
   }
   if(u.pathname==='/api/account/mail-translation/message') {
     if(method==='GET') {
       if(u.searchParams.get('accountId')!==account || u.searchParams.get('threadId')!==thread || u.searchParams.get('messageId')!==message) throw Error('Translation read must be scoped to one original');
       window.translationReads=(window.translationReads || 0)+1;
       return Response.json(window.translationState ?? JSON.parse(sessionStorage.getItem('reader-translation-state') || '{"status":"missing"}'));
     }
     if(method!=='POST') throw Error('Unexpected translation method');
     const payload=await readPayload();
     if(payload.accountId!==account || payload.threadId!==thread || payload.messageId!==message || Object.keys(payload).some(key=>!['accountId','threadId','messageId','retry'].includes(key))) throw Error('Unexpected translation payload');
     window.translationRequests.push(payload);
     if(window.holdTranslation) {
       const signal=init?.signal ?? uri.signal;
       window.translationWasAborted=false;
       signal?.addEventListener('abort', () => { window.translationWasAborted=true; }, {once:true});
       await new Promise(resolve => { window.releaseTranslation=resolve; });
       return Response.json({status:'ready',translatedText:'迟到译文'});
     }
     const lastGood=(window.translationState ?? JSON.parse(sessionStorage.getItem('reader-translation-state') || '{}')).translatedText;
     window.translationState={status:'pending',translatedText:lastGood};
     return Response.json(window.translationState);
   }
   if(u.pathname==='/api/integrations/gmail') return Promise.resolve(Response.json({trackingAvailable:false,callbackUrl:'',configured:{name:'Fixture',applicationId:'fixture',region:'us',accounts:[{email:'first@example.test',provider:'google'}]}}));
   if(u.pathname==='/api/account/mail-preferences') return Promise.resolve(Response.json({
     mailRemoteImagesEnabled: sessionStorage.getItem('reader-images')==='on',
     mailRemoteImagesMode:sessionStorage.getItem('reader-images')==='on'?'always':sessionStorage.getItem('reader-images')==='never'?'never':'manual',mailOpenTrackingEnabled:${threadHeaderAudit || trackingAudit},mailBlockTrackersEnabled:true,
     mailNotificationsEnabled:false,mailNotificationScope:'all',mailNotificationPreview:true,mailNotificationSound:false,
     quietHoursEnabled:${trackingAudit},quietHoursStart:${trackingAudit}?'00:00':'22:00',quietHoursEnd:${trackingAudit}?'23:59':'08:00',browserNotificationsEnabled:false,
     mailDefaultSendAccount:'primary',mailDefaultReplyMode:'reply',mailUndoSendSeconds:0,mailAutoArchiveOnSend:false,mailBlockedSenders:[]
   }));
   if(u.pathname.endsWith('/mail/accounts'))
     return Promise.resolve(Response.json({accounts:[{id:account,email:'first@example.test',provider:'google',canWrite:true,signatureHtml:'<p><strong>Signature fixture</strong></p>',defaultNewSignature:sessionStorage.getItem('signature-mode')!=='reply',defaultReplySignature:sessionStorage.getItem('signature-mode')==='reply',...(${sendAsAliases} ? {aliases:['alias@example.test']} : {})},{id:'b'.repeat(64),email:'second@example.test',provider:'google',canWrite:${process.argv.includes('--compose-staged-sender')}}]}));
   if (${sendAsAliases} && u.pathname.endsWith('/mail/aliases')) {
     if (method!=='GET'||u.searchParams.get('account')!==account) throw Error('Unscoped alias lookup');
     if (!window.aliasesReady) {
       await new Promise(resolve => { window.releaseAliasProfiles=()=>{window.aliasesReady=true;resolve();}; });
     }
     if (sessionStorage.getItem('alias-profile-missing')==='yes') return Response.json({aliases:[],providerSenderName:'Primary',sendAsProfiles:[{email:'first@example.test',displayName:'Primary',isPrimary:true,isDefault:true}]});
     return Response.json({aliases:['alias@example.test'],providerSenderName:'Primary',
       sendAsProfiles:[{email:'first@example.test',displayName:'Primary',isPrimary:true,isDefault:true},
         {email:'alias@example.test',displayName:'Alias',replyTo:'alias-replies@example.test',
           signature:'<p>Alias fixture signature</p>',isPrimary:false,isDefault:false}]});
   }
   if (u.pathname.endsWith('/mail/star') && ${starOnly}) {
     if (method !== 'POST' || u.searchParams.get('account') !== account) throw Error('Unscoped star update');
     const payload = await readPayload();
     if (payload.thread !== thread || typeof payload.starred !== 'boolean') throw Error('Invalid star update');
     window.starRequests = (window.starRequests || 0) + 1;
     const succeed = await new Promise((resolve) => { window.resolveStar = resolve; });
     if (!succeed) return Response.json({ error:'provider_unavailable' }, { status: 502 });
     window.starred = payload.starred;
     return Response.json({ starred: payload.starred });
   }
   if(u.pathname.endsWith('/mail/archive') || u.pathname.endsWith('/mail/unread')) {
     if(method!=='POST'||u.searchParams.get('account')!==account) throw Error('Unscoped thread mutation');
     const payload=await readPayload();
     if(payload.thread!==thread) throw Error('Wrong thread in mutation');
     const action=u.pathname.split('/').pop();
     window.threadActions.push(action);
     if (action==='unread') {
       window.mailReadChecks.push(payload);
       if (${process.argv.includes('--optimistic-read-only')} && payload.message) {
         const outcome = await new Promise(resolve => { window.resolveReadAck=resolve; });
         if (outcome === 'denied') return Response.json({error:'provider_auth'},{status:403});
       }
     }
     return Promise.resolve(Response.json(action==='archive'?{archived:true}:{unread:payload.unread}));
   }
   if (u.pathname.endsWith('/mail/drafts/attachments') && method === 'DELETE') {
     if (${process.argv.includes('--compose-staged-discard-recovery')} && !u.searchParams.has('clientUploadKey') && !u.searchParams.has('prepareKey')) {
       window.__wholeDraftDiscards ||= [];
       window.__wholeDraftDiscards.push({account:u.searchParams.get('account'),draft:u.searchParams.get('draftLocalId')});
       return sessionStorage.getItem('offline-discard') === 'yes'
         ? Response.json({error:'provider_unavailable'},{status:503})
         : Response.json({deleted:true});
     }
     if (window.__stagedUploads && u.searchParams.has('clientUploadKey')) {
       window.__revokedUploadKeys ||= [];
       window.__revokedUploadKeys.push({account:u.searchParams.get('account'),key:u.searchParams.get('clientUploadKey')});
       return Response.json({deleted:true});
     }
     if (window.__stagedUploads && u.searchParams.has('prepareKey')) {
       window.__preparationCalls ||= [];
       window.__preparationCalls.push({
         key: u.searchParams.get('prepareKey'),
         finish: u.searchParams.get('finishPreparation') === 'true',
       });
       return Response.json({deleted:true});
     }
     return Response.json({error:'provider_unavailable'}, {status:405});
   }
   if (${scheduledSend} && u.pathname.endsWith('/mail/scheduled')) {
     if (method!=='GET'||u.searchParams.get('account')!==account) throw Error('Unscoped scheduled mail');
     window.scheduledReads=(window.scheduledReads||0)+1;
     if (window.denyReservationCheck) return Response.json({error:'forbidden'},{status:403});
     const submissions=window.name==='scheduled-peer'?parent.signatureSends:window.signatureSends;
     const items=submissions.map((item,i)=>({
       requestKey:item.requestKey, jobId:'90000000-0000-4000-8000-'+String(i+1).padStart(12,'0'),
       revision: '80000000-0000-4000-8000-000000000001', scheduledAt:item.scheduledAt,
       subject:item.subject, to:item.to.map(v=>v.email), kind:item.kind, fileCount:item.files?.length ?? 0,
     }));
     if (${loseScheduledResponse} && items.length) sessionStorage.setItem('scheduled-items',JSON.stringify(items));
     return Response.json({items:items.length?items:JSON.parse(sessionStorage.getItem('scheduled-items')||'[]')});
   }
   if(u.pathname.endsWith('/mail/send')) {
     if(method!=='POST'||u.searchParams.get('account')!==account) throw Error('Unscoped test send');
     window.signatureSends.push(await readPayload());
     const jobId='90000000-0000-4000-8000-'+String(window.signatureSends.length).padStart(12,'0');
     if (${loseScheduledResponse} && window.signatureSends.length===2) throw new TypeError('Lost admission response');
     if (${scheduledSend}) return Response.json({sent:false,jobId,state:'pending',undoUntil:window.signatureSends.at(-1).scheduledAt},{status:202});
     if (${optimisticSent}) {
       window.releaseSentPost=undefined;
       await new Promise(resolve=>{window.releaseSentPost=resolve;});
     }
     return Promise.resolve(Response.json({sent:false,jobId,state:'pending'},{status:202}));
   }
   if (${scheduledSend} && method==='GET' && u.pathname.startsWith('/api/mail/send/')) {
     window.replyStatusReads=(window.replyStatusReads||0)+1;
     const lost=window.signatureSends[1];
     if (${loseScheduledResponse} && lost && u.pathname==='/api/mail/send/'+lost.requestKey) {
       window.lostKeyChecked=lost.requestKey;
       return Response.json({jobId:'90000000-0000-4000-8000-000000000002',state:'pending',undoUntil:lost.scheduledAt});
     }
     throw Error('Unexpected status poll for a confirmed future reservation');
   }
   if (new RegExp('/mail/send/90000000-0000-4000-8000-[0-9]{12}$').test(u.pathname)) {
     window.replyStatusReads=(window.replyStatusReads||0)+1;
     if (${optimisticSent}) {
       const jobId=u.pathname.split('/').at(-1);
       return Response.json(jobId.endsWith('2')
         ? {jobId,state:'failed',errorCode:'provider_auth'}
         : {jobId,state:'sent',...(window.deliverSent ? {threadId:${JSON.stringify(deliveredThread)}} : {})});
     }
     return Promise.resolve(Response.json({
       jobId:u.pathname.split('/').at(-1),
       state:${replyReconcile} && !window.acceptReply?'pending':'sent',
       ...(${replyReconcile} ? {messageId:window.archiveReply?${JSON.stringify(archivedReplyId)}:'f'.repeat(64)} : {}),
     }));
   }
   if(u.pathname.endsWith('/mail/inbox')) {
     if (${optimisticSent} && u.searchParams.get('view')==='sent') {
       return Response.json({threads:window.deliverSent ? [{
         id:${JSON.stringify(deliveredThread)},subject:'New message optimistic fixture',snippet:'Independent body',
         timestamp:Math.floor(Date.now()/1000),unread:false,starred:false,count:1,hasAttachments:false,
         representativeFrom:[{name:'',email:'first@example.test'}],
         representativeTo:[{name:'',email:'receiver@example.test'}],participants:[{name:'Recipient',email:'receiver@example.test'}],
       }] : [],nextCursor:null});
     }
     if (${process.argv.includes('--list-skeleton-only')} && !window.releaseMailList) {
       await new Promise((resolve) => { window.releaseMailList = resolve; });
     }
     const row={id:thread,subject:'Fixture',unread:true,starred:window.starred===true,hasAttachments:true,snippet:'One thread only',timestamp:1800000000,participants:[{name:'Fixture',email:'fixture@example.test'}],count:1};
     if (${trackingAudit}) {
       const headers = new Headers(init?.headers ?? (uri instanceof Request ? uri.headers : undefined));
       if(headers.get('x-getrich-mail-identity')!=='1') throw Error('Missing message identity opt-in');
       row.trackingMessageId=window.changedReceipt ? message : '${earlierMessage}';
       if(window.changedReceipt) row.snippet='New pending recipient';
       if(!window.omitReceipt) row.tracking='pending';
     }
     if(sessionStorage.getItem('merged-reply')==='yes') {
       row.originalThreadIds=[${JSON.stringify(deliveredThread)},'00000000-0000-4000-8000-000000000009'];
       row.conversationId=thread;
       row.isMerged=true;
       row.providerThreadCount=2;
     }
     const today = new Date();
     today.setHours(9, 7, 0, 0);
     const yesterday = new Date(today);
     yesterday.setDate(yesterday.getDate() - 1);
     const threads = ${process.argv.includes('--list-date-only')} ? [
       {...row, id:'00000000-0000-4000-8000-000000000002', subject:'Today fixture', timestamp:Math.floor(today.getTime()/1000)},
       {...row, subject:'Yesterday fixture', timestamp:Math.floor(yesterday.getTime()/1000)},
     ] : ${starOnly} && u.searchParams.get('view')==='starred' && !row.starred ? [] : [row];
     return Promise.resolve(Response.json({threads,nextCursor:null}));
   }
   if(u.pathname.endsWith('/mail/total-count')) return Promise.resolve(Response.json({totalCount:1}));
   if(u.pathname.endsWith('/mail/unread-count')) return Promise.resolve(Response.json({unreadCount:1}));
   if(u.pathname.endsWith('/mail/contact-picture')) {
     if (${process.argv.includes('--crm-link-on-demand')}) return Response.json({url:null});
     const target=u.searchParams.get('email');
     const url=sessionStorage.getItem('avatar-fallback')!=='on' && ['sender@example.test','first@example.test'].includes(target)
       ? 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII='
       : null;
     if (${contactAvatarsOnly}) {
       const callKey='avatar-fixture-requests:'+target;
       const count=Number(sessionStorage.getItem(callKey)||0)+1;
       sessionStorage.setItem(callKey,String(count));
       if(target==='sender@example.test' && count===1) return Response.json({code:'provider_unavailable'}, {status:503});
       return Response.json({url,source:url?(target==='sender@example.test'?'brand':'contact'):'initials'});
     }
     return Response.json({url});
   }
   const original={id:message,sent:sessionStorage.getItem('reader-sent')==='yes',bodyMissing:false,truncated:${foldTruncated},from:[{email:sessionStorage.getItem('reader-from-self')?'first@example.test':'sender@example.test',name:'Sender'}],replyTo:[{email:'reply@example.test',name:'Reply Desk'}],to:[{email:${sendAsAliases}?'alias@example.test':'first@example.test',name:''}],cc:${process.argv.includes('--signature-only')} ? [{email:'cc@example.test',name:'CC Fixture'}] : ${contactAvatarsOnly} ? [{email:'absent@example.test',name:'Absent Avatar'}] : [],subject:'Fixture',timestamp:1800000000,snippet:'Preview',inlineIds:${JSON.stringify(['logo@example.test', ...extraCidIds, ...(readerImagePolicy ? ['quoted@fixture.test'] : [])])},body:${JSON.stringify(markup)},files:['proof.pdf'],attachments:[{id:attachment,filename:'proof.pdf',contentType:'application/pdf',byteSize:4}]};
   if (${process.argv.includes('--signature-only')}) {
     const depth = Number(sessionStorage.getItem('quote-depth'));
     if (depth) original.body = original.body.replace('<p>Full content</p>', '<p>Full content</p>' +
       '<div class="gmail_quote gmail_quote_container"><div class="gmail_attr">Author wrote:</div><blockquote class="gmail_quote">'.repeat(depth) +
       '<p>Oldest message</p>' + '</blockquote></div>'.repeat(depth));
   }
   if (sessionStorage.getItem('merged-reply') === 'yes') {
     original.originalThreadId = ${JSON.stringify(deliveredThread)};
     original.conversationId = thread;
   }
   if (${threadHeaderAudit || trackingAudit} && original.id===message) {
     if (!window.omitReceipt) original.tracking=${trackingAudit} ? 'pending' : 'opened';
     original.sent=true;
     original.from=[{email:'first@example.test',name:'Fixture'}];
     original.timestamp=Math.floor(Date.now()/1000);
   }
   if (${process.argv.includes('--async-compose-source')}) {
     original.files.push('second.pdf');
     original.attachments.push({id:'f'.repeat(64),filename:'second.pdf',contentType:'application/pdf',byteSize:4});
   }

   if (${exportOnly}) {
     original.originalThreadId=${JSON.stringify(deliveredThread)};
     original.conversationId=thread;
     Object.assign(original.attachments[0], {assetRef:'asset-first', sourceRevision:'rev1', authGeneration:1});
   }
   if (attachmentAudit) original.attachments.push(
     {id:picture,filename:'design.png',contentType:'image/png',byteSize:68},
     {id:vector,filename:'brand.svg',contentType:'image/svg+xml',byteSize:svgFixture.length},
   );
   if (attachmentAudit && sessionStorage.getItem('reader-design-samples')) {
     original.attachments.push(
       {id:'8'.repeat(64),filename:'layout.ai',contentType:'application/pdf',byteSize:512},
       {id:'9'.repeat(64),filename:'art.eps',contentType:'application/postscript',byteSize:512},
       {id:'a'.repeat(64),filename:'legacy.ai',contentType:'application/octet-stream',byteSize:512},
       {id:'b'.repeat(64),filename:'oversize.pdf',contentType:'application/pdf',byteSize:9 * 1024 * 1024},
     );
   }
   if(u.pathname.endsWith('/mail/thread-route')) {
     if (window.holdDraftThreadRoute) {
       window.draftThreadRouteStarted = true;
       await new Promise(resolve => { window.releaseDraftThreadRoute = resolve; });
       window.draftThreadRouteResolved = true;
     }
     return Response.json({account,thread:{id:thread,subject:'Fixture',unread:true,starred:false}});
   }
   if(u.pathname.endsWith('/mail/sync-status') || u.pathname.endsWith('/mail/sync-status-batch')) {
     let status = {enabled:false,state:'idle',syncedCount:0,totalCount:null,lastCompletedAt:null};
     if (${process.argv.includes('--visible-read-only')}) {
       const tick=window.mailReadTick ?? 0;
       window.mailReadPolled=tick;
       const lastSyncedAt=new Date(1800000000000+tick*1000).toISOString();
       status = {enabled:true,state:'complete',syncedCount:1+tick,totalCount:null,lastCompletedAt:lastSyncedAt,lastSyncedAt};
     }
     return Response.json(u.pathname.endsWith('-batch') ? {items:u.searchParams.get('accounts').split(',').map(account=>({outcome:'ok',account,status}))} : status);
   }
   if(u.pathname.endsWith('/mail/thread')) {
     if (${exportOnly}) {
       if (!u.searchParams.has('cursor')) return Response.json({source:'archive',messages:[original],nextCursor:'b'.repeat(64)});
       window.exportTail = {source:'archive',messages:[{...original,id:'e'.repeat(64),originalThreadId:thread,
         timestamp:1700000000,attachments:[{...original.attachments[0],assetRef:'asset-reply'}]}],nextCursor:null};
       if (['cache','sqlite','missing'].includes(window.exportFault)) return Response.json({error:'mail_cursor_expired'}, {status:409});
       if (window.exportFault === 'split') {
         delete window.exportTail.messages[0].conversationId;
         window.exportTail.messages[0].originalThreadId = original.originalThreadId;
       }
       return Response.json(window.exportTail);
     }
     const visibilityAudit=${process.argv.includes('--visible-read-only')};
     const first={...original,body:'',bodyMissing:true,...(visibilityAudit?{unread:false}:${process.argv.includes('--optimistic-read-only')}?{unread:true}:{}),
       ...(${replyReconcile} ? {timestamp:Math.floor(Date.now()/1000)-60} : {})};
     const later=(window.mailReadFixture ?? []).map(({id, unread, outgoing},i)=>({
       ...first,id,unread,sent:outgoing===true,subject:'Arrival '+i,timestamp:1800000001+i
     }));
     if (${process.argv.includes('--thread-middle-only')}) {
       return Response.json({messages:[
         first, ...Array.from({length:5},(_,i)=>({...first,id:String(i+1).repeat(64),
           subject:'Thread fixture '+i,timestamp:1800000001+i,body:'<p>Middle-group fixture</p>',bodyMissing:false,
           files:[],attachments:[],inlineIds:[],
         })),
       ],nextCursor:null});
     }
     if (${replyReconcile} && window.archiveReply) {
       const payload=window.signatureSends[0];
       const cid=payload.files[0].content_id;
       const reply={...first,id:${JSON.stringify(archivedReplyId)},subject:payload.subject,sent:true,unread:false,
         bodyMissing:false,body:payload.body,inlineIds:[cid],files:[],attachments:[],
         from:[{email:'first@example.test',name:'Fixture'}],timestamp:Math.floor(Date.now()/1000),
       };
       return Response.json({messages:[first,reply],nextCursor:null});
     }
     return Promise.resolve(Response.json({messages:[first,...(visibilityAudit?later:[])],nextCursor:null}));
   }
   if(u.pathname.endsWith('/mail/inline-image') && sessionStorage.getItem('reader-cid-fail')) {
     return Response.json({error:'provider_unavailable'},{status:502});
   }
   if(u.pathname.endsWith('/mail/inline-image')) {
     const cid=u.searchParams.get('cid');
     window.cidRequests.push(cid);
     if (${replyReconcile} && cid===window.signatureSends[0]?.files?.[0]?.content_id) {
       return Response.json({url:window.originalReplyScreenshot});
     }
     if (${bodyBeforeMedia}) {
       const visible=[...document.querySelectorAll('.mx-provider-message')].find(el=>el.shadowRoot)?.shadowRoot;
       window.textReadyForCid.push(visible?.textContent.includes('Full content')===true);
       if (cid==='logo@example.test' || cid==='extra+0@fixture.test') {
         const status=await new Promise(resolve=>{window.releaseFixtureImage[cid]=resolve;});
         if (status!==200) return Response.json({error:'provider_unavailable'},{status});
       }
     }
     return Promise.resolve(Response.json({url:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII='}));
   }
   if(u.pathname.endsWith('/mail/attachment')){
     const file=u.searchParams.get('attachment');
     if (u.searchParams.get('preview')==='thumb' &&
         (file===attachment || ['8','9','a','b'].some(digit => file === digit.repeat(64)))) {
       if (u.searchParams.get('account')!==account || u.searchParams.get('thread')!==thread || u.searchParams.get('message')!==message) throw Error('Design thumbnail scope mismatch');
       window.designThumbnailRequests.push(file);
       if (!attachmentAudit || file==='a'.repeat(64)) return Response.json({error:'attachment_preview_unavailable'}, {status:415});
       const canvas = new OffscreenCanvas(32,16);
       const context = canvas.getContext('2d');
       context.fillStyle = '#da5328';
       context.fillRect(0,0,32,16);
       return new Response(await canvas.convertToBlob({type:'image/webp'}),{headers:{
         'content-type':'image/webp','x-getrich-mail-variant':'thumbnail',
       }});
     }
     if (attachmentAudit && ['8','9','a'].some(digit=>file===digit.repeat(64))) {
       window.attachmentRequests++;
       if (u.searchParams.has('preview') || u.searchParams.get('account')!==account ||
           u.searchParams.get('thread')!==thread || u.searchParams.get('message')!==message) throw Error('Invalid design request');
       if (file==='8'.repeat(64)) return new Response('%PDF-1.7',{headers:{'content-type':'application/pdf'}});
       if (window.invalidDesign) return new Response('Unsupported design');
       const bytes=Uint8Array.from(atob(window.designOriginal), c=>c.charCodeAt(0));
       return new Response(bytes,{headers:{'content-type':'application/postscript'}});
     }
     if (u.searchParams.get('account')!==account || u.searchParams.get('thread')!==thread || u.searchParams.get('message')!==message || ![attachment,picture,vector].includes(file)) throw Error('Attachment scope mismatch');
     window.attachmentRequests++;
     if (${process.argv.includes('--async-compose-source')} && window.holdForwardAttachment) {
       const signal = init?.signal ?? (uri instanceof Request ? uri.signal : undefined);
       await new Promise((resolve, reject) => {
         window.releaseForwardFixture=resolve;
         window.forwardGated=(window.forwardGated||0)+1;
         signal?.addEventListener('abort', () => {
           window.forwardAborted=(window.forwardAborted||0)+1;
           reject(signal.reason);
         }, { once:true });
       });
     }

     window.attachmentLimits.push([file,u.searchParams.get('maxBytes')]);
     if (window.failForwardAttachment) return Response.json({error:'provider_unavailable'},{status:502});
     if(file===vector) return new Response(svgFixture,{headers:{'content-type':'application/octet-stream'}});
     if(file===picture){
       if (window.failImage) return Promise.resolve(Response.json({error:'provider_unavailable'},{status:502}));
       const bytes=Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII='), c=>c.charCodeAt(0));
       const thumbHeaders = u.searchParams.get('preview') === 'thumb'
         ? {'content-type':'image/png','x-getrich-mail-variant':'original-fallback'}
         : {'content-type':'application/octet-stream'};
       return Promise.resolve(new Response(bytes,{headers:thumbHeaders}));
     }
     return Promise.resolve(new Response('test',{headers:{'content-type':'application/octet-stream'}}));
   }
   if(u.pathname.endsWith('/mail/message')){
     window.mailBodyReads++;
     if (${longMailFold} && u.searchParams.get('purpose') === 'compose') {
       window.foldOriginalReads=(window.foldOriginalReads ?? 0)+1;
       if (u.searchParams.get('account')!==account || u.searchParams.get('thread')!==thread || u.searchParams.get('message')!==message) throw Error('Unscoped reader original');
       if(window.foldFail) return Response.json({error:'provider_unavailable'},{status:503});
       return Response.json({message:{...original,truncated:false,body:original.body.replace('</body>','<p>Expanded original tail fixture</p></body>')}});
     }
     if (${process.argv.includes('--async-compose-source') || replyLayout} && u.searchParams.get('purpose') === 'compose') {
       if (u.searchParams.get('account') !== account || u.searchParams.get('thread') !== thread || u.searchParams.get('message') !== message) throw Error('Unscoped compose original read');
       window.composeReads++;
       const signal = init?.signal ?? (uri instanceof Request ? uri.signal : undefined);
       if (!window.composeGateReleased) await new Promise((resolve, reject) => {
         window.releaseComposeFixture=()=>{window.composeGateReleased=true;resolve();};
         signal?.addEventListener('abort', () => reject(signal.reason), { once:true });
       });
       if (window.composeFixtureFails) return Response.json({error:'provider_unavailable'},{status:503});
       return Response.json({message:{...original,body:original.body.replace('</body>','<p>Verified original tail</p></body>')}});
     }

     if (${process.argv.includes('--thread-motion-only') || process.argv.includes('--thread-cancel-only') || coldReplyLayout} && !window.releaseMessageBody) {
       const signal = init?.signal ?? (uri instanceof Request ? uri.signal : undefined);
       window.mailBodyWasAborted = false;
       signal?.addEventListener('abort', () => { window.mailBodyWasAborted = true; }, { once:true });
       await new Promise((resolve) => { window.releaseMessageBody = resolve; });
     }
     return Response.json({message:original});
   }
   return native(uri,init);
 };
 }`,
  });
  const openPath = (path) => call('Page.navigate', { url: new URL(path, origin).href });
  const check = async (expression) => {
    for (let n = 0; n < 75; n++) {
      if (await evaluate(expression).catch(() => false)) return;
      await wait(95);
    }
    throw Error(
      'Not observed: ' +
        expression +
        '; actual route: ' +
        (await evaluate('location.pathname+location.search')) +
        '; fixture view: ' + (await evaluate('document.body.innerText.slice(-800)')),
    );
  };
  const click = async (selector) => {
    await check('!!document.querySelector(' + JSON.stringify(selector) + ')');
    await evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
  };
  const reader = "[...document.querySelectorAll('.mx-provider-message')].find(el=>el.shadowRoot)?.shadowRoot";
  const select = (selector) => reader + '?.querySelector(' + JSON.stringify(selector) + ')';
  const style = (selector, property) => 'getComputedStyle(' + select(selector) + ').' + property;
  const openLetter = async () => {
    await openPath('/app/mail');
    await click('.mx-row');
    await check("[...document.querySelectorAll('.mx-thread-trigger')].some(el=>el.getAttribute('aria-expanded')==='true')");
    await check("[...document.querySelectorAll('.mx-provider-message')].some(el=>el.shadowRoot?.querySelector('img[alt=Logo]')?.naturalWidth===1)");
  };

  if (trackingAudit) {
    const label = "document.querySelector('[data-mail-tracking=opened]')?.getAttribute('aria-label')";
    const reads = '[window.pageReads,window.mailBodyReads]';
    await openPath('/app/mail?tab=sent');
    await check("!!document.querySelector('.mx-row [data-mail-tracking=pending]') && window.receiptReads.length>0");
    await check("typeof window.offerOpen==='function'");
    assert.deepEqual(await evaluate('window.receiptReads[0]'),[accountId,earlierMessage]);
    const listReads=await evaluate(reads);
    await evaluate(`window.receipts['${earlierMessage}']='2026-12-30T05:15:20Z';window.offerOpen()`);
    await check(label+"==='2026-12-30 13:15 已打开'");
    await check("window.claims[0]?.accept===false");
    assert.deepEqual(await evaluate(reads),listReads);
    assert.equal(await evaluate("!!document.querySelector('[data-sonner-toast]')"),false);
    // Same mailbox, conversation, seconds and count. Only the tracked
    // message has changed, so the old open cannot apply.
    await evaluate("window.changedReceipt=true;window.dispatchEvent(new Event('offline'))");
    await evaluate("window.dispatchEvent(new Event('online'))");
    await check("document.body.innerText.includes('New pending recipient') && !!document.querySelector('.mx-row [data-mail-tracking=pending]')");
    await check(`window.receiptReads.at(-1)[1]==='${messageId}'`);
    await click('.mx-row');
    await check("!!document.querySelector('.mx-thread-header-meta [data-mail-tracking=pending]') && window.mailBodyReads>0");
    await check(`window.receiptReads.at(-1)[1]==='${messageId}'`);
    const threadReads=await evaluate(reads);
    await evaluate(`window.receipts={'${messageId}':'2026-12-30T05:16:01Z'}`);
    // No notification, focus change or manual refresh.
    await wait(5000);
    await check(label+"==='2026-12-30 13:16 已打开'");
    const point = await evaluate("(()=>{const r=document.querySelector('[data-mail-tracking]').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
    await call('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
    await check("document.querySelector('.mx-action-tip[data-open]')?.textContent==='2026-12-30 13:16 已打开'");
    await evaluate(`window.receipts={'${messageId}':'2026-12-30T05:18:00Z'};window.dispatchEvent(new Event('online'))`);
    await check(label+"==='2026-12-30 13:18 已打开'");
    const count=await evaluate('window.receiptReads.length');
    await evaluate(`window.receipts={'${messageId}':'2026-12-30T05:14:00Z'};window.dispatchEvent(new Event('focus'))`);
    await check('window.receiptReads.length>'+count);
    await wait(150);
    assert.equal(await evaluate(label),'2026-12-30 13:18 已打开');
    assert.deepEqual(await evaluate(reads),threadReads);
    if (trackingDesktop) assert.equal(await evaluate('window.trackingBridgeReads===window.receiptReads.length'),true);
    assert.equal(await evaluate("!!document.querySelector('[data-sonner-toast]')"),false);
    await evaluate("window.omitReceipt=true;history.back()");
    await check("!!document.querySelector('.mx-row') && location.search==='?tab=sent'");
    await check(label+"==='2026-12-30 13:18 已打开'");
    await click('.mx-row');
    await check("!!document.querySelector('.mx-thread-header-meta') && "+label+"==='2026-12-30 13:18 已打开'");
    if (trackingDesktop) {
      await evaluate("sessionStorage.setItem('review-sqlite','yes')");
      await openPath('/app/mail?tab=sent');
      await check("!!document.querySelector('.mx-row')");
      await click('.mx-row');
      await check("window.localThreadRead && !!document.querySelector('.mx-thread-header-meta')");
      await check("window.receiptReads.some(([,refs])=>refs.includes('676574726963682d6172636869766501'+'7'.repeat(32)))");
      assert.equal(await evaluate("!!document.querySelector('.mx-thread-header-meta [data-mail-tracking]')"),false);
      await evaluate("window.dispatchEvent(new Event('offline'))");
      await evaluate(`window.reconnected=true;window.receipts['676574726963682d6172636869766501'+'7'.repeat(32)]='2026-12-30T05:20:00Z';window.dispatchEvent(new Event('online'));window.dispatchEvent(new Event('focus'));window.offerOpen?.()`);
      await check("document.querySelector('.mx-thread-header-meta [data-mail-tracking]')?.getAttribute('aria-label')==='2026-12-30 13:20 已打开'");
      assert.equal(await evaluate('window.trackingBridgeReads===window.receiptReads.length'),true);
    }
    console.log('Sent and reader tracking: muted offer, missed event, local tooltip, online/focus and stale receipts verified.');
    break regression;
  }

  if (contactAvatarsOnly) {
    await openLetter();
    const count = (email) => `Number(sessionStorage.getItem(${JSON.stringify('avatar-fixture-requests:'+email)})||0)`;
    const owner = '.mx-account-trigger [data-slot=avatar-image]';
    const sender = '.mx-thread-contact-trigger [data-slot=avatar-image]';
    const reply = '.mx-thread-reply-prompt [data-slot=avatar-image]';
    const loaded = (selector) => `document.querySelector(${JSON.stringify(selector)})?.naturalWidth===1`;
    await check(loaded(owner));
    await check(loaded(reply));
    await check(count('absent@example.test') + '===1');
    await check(count('sender@example.test') + '===1');
    await check(`document.querySelector('.mx-thread-contact-trigger [data-slot=avatar-fallback]')?.textContent==='S'`);
    assert.equal(await evaluate(count('first@example.test')), 1, 'owner and reply share the same query');
    // Full reopen creates a new reader; the prior 503 was never persisted as
    // a successful missing avatar and must not stop this new lookup.
    await openLetter();
    await check(loaded(sender));
    await check(loaded(owner));
    await check(loaded(reply));
    assert.equal(await evaluate(count('sender@example.test')), 2);
    console.log('Gmail avatars: own mailbox/reply image, absent contact, 503 fallback and subsequent recovered brand PNG verified.');
    break regression;
  }

  if (longMailFold) {
    await openLetter();
    const viewport = '.mx-mail-body-viewport';
    const control = '.mx-mail-body-disclosure button';
    const geometry = () => evaluate(`(()=>{const v=document.querySelector('${viewport}');const b=v.firstElementChild;return {height:v.clientHeight,natural:b.scrollHeight,window:innerHeight,fade:v.hasAttribute('data-fade'),mask:getComputedStyle(v).maskImage}})()`);
    if (foldShort) {
      await check(`document.querySelector('${viewport}')?.clientHeight > 0`);
      assert.equal(await evaluate(`Boolean(document.querySelector('${control}'))`), false, 'Short mail should not show disclosure');
      assert.equal((await geometry()).fade,false);
      console.log('Short mail: natural height, no disclosure or gradient.');
      break regression;
    }
    await check(`document.querySelector('${viewport}')?.hasAttribute('data-fade') && document.querySelector('${control}')?.textContent.includes('显示全部')`);
    const folded = await geometry();
    assert.ok(folded.height <= folded.window + 1 && folded.natural > folded.height + 1);
    assert.notEqual(folded.mask,'none');
    assert.equal(await evaluate('window.foldOriginalReads ?? 0'),0,'Do not fetch original before disclosure');
    if(foldTruncated){
      await evaluate('window.foldFail=true');
      await click(control);
      await check(`document.querySelector('${control}')?.textContent.includes('重试显示全部')`);
      assert.equal((await geometry()).height,folded.height,'Failure preserves the preview');
      await evaluate('window.foldFail=false');
    }
    await click(control);
    await check(`document.querySelector('${control}')?.getAttribute('aria-expanded')==='true'`);
    if(foldTruncated) await check(reader + '?.textContent.includes("Expanded original tail fixture")');
    const expanded = await geometry();
    assert.ok(expanded.height > folded.height);
    assert.equal(expanded.fade,false);
    assert.equal(expanded.mask,'none');
    assert.equal(await evaluate('window.foldOriginalReads ?? 0'),foldTruncated?2:0);
    await click(control);
    await check(`document.querySelector('${viewport}')?.hasAttribute('data-fade')`);
    assert.ok((await geometry()).height <= folded.window + 1);
    console.log(`Long mail: ${folded.height}px of ${folded.natural}px, expanded ${expanded.height}px, retry and re-collapse verified (original=${foldTruncated}).`);
    break regression;
  }

  if (sendAsAliases) {
    const modal = '.mx-mail-compose-dialog[data-open]';
    const editor = modal + ' [contenteditable=true]';
    const identity = modal + ' [aria-label^="发件身份："]';
    const send = modal + ' button[type=submit]';
    await openLetter();
    await click('[data-mail-action=reply]:not(:disabled)');
    await check(`Boolean(document.querySelector('${editor}')) && typeof window.releaseAliasProfiles === 'function'`);
    await evaluate(`document.querySelector('${editor}').focus()`);
    await call('Input.insertText', { text: 'Alias mail fixture body' });
    await check(`document.querySelector('${modal}')?.textContent.includes('不附加原文')`);
    assert.equal(await evaluate(`document.querySelector('${send}').disabled`), true, 'A known but not verified alias must not be sent');
    assert.equal(await evaluate('window.signatureSends.length'), 0);
    const measureAlias = () => evaluate(`(()=>{const m=document.querySelector('${modal}');const h=s=>m.querySelector(s)?.getBoundingClientRect().height || 0;return {height:m.getBoundingClientRect().height,footer:h('.mx-compose-footer'),error:h('.mx-compose-save-error'),sender:h('.mx-compose-sender'),extras:h('.mx-compose-extras'),body:h('.mx-compose-edit-area')}})()`);
    await check(`(()=>{const trigger=document.querySelector('${identity}');return Boolean(document.getElementById(trigger?.getAttribute('aria-describedby'))?.textContent.includes('正在核验发件别名身份'))})()`);
    const pendingGeometry = await measureAlias();
    assert.equal(pendingGeometry.error, 0, 'An alias check is pending, not a footer error');
    await evaluate('window.releaseAliasProfiles()');
    await check(`document.querySelector('${identity}')?.getAttribute('aria-label') === '发件身份：alias@example.test' && !document.querySelector('${send}').disabled && !document.querySelector('${identity}').hasAttribute('aria-describedby') && Boolean(document.querySelector('${modal} .mx-compose-signature'))`);
    const verifiedGeometry = await measureAlias();
    assert.equal(verifiedGeometry.footer, pendingGeometry.footer, 'Alias verification must not resize the footer');
    assert.equal(verifiedGeometry.sender, pendingGeometry.sender, 'Alias verification must not resize the identity row');
    assert.equal(verifiedGeometry.body, pendingGeometry.body);
    assert.equal(verifiedGeometry.error, 0);
    // The new verified identity actually has a signature; only that content may change geometry.
    assert.ok(Math.abs((verifiedGeometry.height - pendingGeometry.height) - (verifiedGeometry.extras - pendingGeometry.extras)) <= 1,
      'Alias verification may add the signature, but not transient status rows');

    await click(identity);
    await check(`[...document.querySelectorAll('[role=menuitemradio]')].some(el=>el.textContent.includes('first@example.test'))`);
    await evaluate(`[...document.querySelectorAll('[role=menuitemradio]')].find(el=>el.textContent.includes('first@example.test')).click()`);
    await check(`document.querySelector('${identity}')?.getAttribute('aria-label') === '发件身份：first@example.test'`);
    // Radio selection keeps the menu open. Reopen only if it closed.
    if (!await evaluate(`[...document.querySelectorAll('[role=menuitemradio]')].some(el=>el.textContent.includes('alias@example.test'))`)) await click(identity);
    await check(`[...document.querySelectorAll('[role=menuitemradio]')].some(el=>el.textContent.includes('alias@example.test'))`);
    await evaluate(`[...document.querySelectorAll('[role=menuitemradio]')].find(el=>el.textContent.includes('alias@example.test')).click()`);
    await check(`document.querySelector('${identity}')?.getAttribute('aria-label') === '发件身份：alias@example.test' && !document.querySelector('${send}').disabled`);
    if (await evaluate("!!document.querySelector('[role=menuitemradio]')")) await click(identity);
    await click(send);
    await check('window.signatureSends.length===1');
    const payload = await evaluate('window.signatureSends[0]');
    assert.equal(payload.fromEmail, 'alias@example.test');
    assert.equal(payload.kind, 'reply');
    assert.match(payload.body, /Alias fixture signature/);
    assert.doesNotMatch(payload.body, /Signature fixture/);
    await check(`!document.querySelector('${modal}')`);
    // Wait until the queued send confirms and clears sendQueue.hasPending()
    // before reloading, otherwise beforeunload blocks headless Page.navigate.
    await check("window.replyStatusReads > 0 && document.body.textContent.includes('已受理')");
    await wait(50);
    // A truly removed alias still needs a visible recovery path and must never send as primary silently.
    await evaluate("sessionStorage.setItem('alias-profile-missing','yes')");
    await openLetter();
    await click('[data-mail-action=reply]:not(:disabled)');
    await check(`Boolean(document.querySelector('${editor}')) && typeof window.releaseAliasProfiles === 'function'`);
    await evaluate(`document.querySelector('${editor}').focus()`);
    await call('Input.insertText', { text: 'Removed alias fixture body' });
    await check(`document.querySelector('${modal}')?.textContent.includes('不附加原文')`);
    await evaluate('window.releaseAliasProfiles()');
    await check(`document.querySelector('${modal} .mx-compose-save-error')?.textContent.includes('当前发件别名暂未验证、已失效或查询失败')`);
    assert.equal(await evaluate(`document.querySelector('${send}').disabled`), true);
    assert.equal(await evaluate('window.signatureSends.length'), 0);
    await click(identity);
    await check(`[...document.querySelectorAll('[role=menuitemradio]')].some(el=>el.textContent.includes('first@example.test'))`);
    await evaluate(`[...document.querySelectorAll('[role=menuitemradio]')].find(el=>el.textContent.includes('first@example.test')).click()`);
    await check(`!document.querySelector('${send}').disabled && !document.querySelector('${modal} .mx-compose-save-error')`);
    console.log('Verified scoped SendAs lookup, stable pending geometry, no send before alias verification, recovery from removed alias, explicit identity switching and isolated alias payload/signature.');
    break regression;
  }
  if (plainTranslation) {
    await openPath('/app/mail');
    await click('.mx-row');
    const original = 'First line\n\nSee https://example.test/proof then reply\n--\nSignature & company';
    const translated = '第一行\n\n查看 https://example.test/proof 然后回复\n--\n签名及公司';
    const body = `${reader}?.querySelector('[data-mail-plain]')`;
    await check(`${body}?.textContent===${JSON.stringify(original)}`);
    await check('window.translationReads===1');
    await click('button[aria-label="显示译文"]');
    await check(`${body}?.textContent===${JSON.stringify(translated)}`);
    assert.equal(await evaluate(`${body}?.querySelector('a')?.href`), 'https://example.test/proof');
    await click('button[aria-label="显示原文"]');
    await check(`${body}?.textContent===${JSON.stringify(original)}`);
    assert.equal(await evaluate('window.translationRequests.length'), 0, 'prepared segments need no provider POST');
    console.log('Plain translation: multiline/entity/link segmentation, visible signature separator and original restoration.');
    break regression;
  }

  if (starOnly) {
    await openLetter();
    const star = "document.querySelector('[data-mail-action=star]')";
    const selectFolder = (name) => evaluate(
      "Array.from(document.querySelectorAll('.mx-folder')).find(el => el.textContent.trim().startsWith(" +
      JSON.stringify(name) + ")).click()",
    );
    await click('[data-mail-action=star]:not(:disabled)');
    await check(star + "?.getAttribute('aria-pressed') === 'true' && window.starRequests === 1");
    await selectFolder('收藏');
    await check("document.querySelector('.mx-heading h1')?.textContent === '收藏' && document.querySelector('.mx-row')?.textContent.includes('Fixture')");
    await evaluate("window.resolveStar(false)");
    await check("!document.querySelector('.mx-row') && document.body.innerText.includes('暂无收藏邮件')");
    await selectFolder('收件箱');
    await click('.mx-row');
    await click('[data-mail-action=star]:not(:disabled)');
    await check(star + "?.getAttribute('aria-pressed') === 'true' && window.starRequests === 2");
    await evaluate("window.resolveStar(true)");
    await check(star + "?.getAttribute('aria-pressed') === 'true' && !" + star + ".disabled");
    await selectFolder('收藏');
    await check("document.querySelector('.mx-heading h1')?.textContent === '收藏' && !!document.querySelector('.mx-row [aria-label=已收藏]')");
    await click('.mx-row');
    await click('[data-mail-action=star]:not(:disabled)');
    await check(star + "?.getAttribute('aria-pressed') === 'false' && window.starRequests === 3");
    await evaluate("window.resolveStar(true)");
    await check(star + "?.getAttribute('aria-pressed') === 'false' && !" + star + ".disabled");
    await click('[aria-label=返回列表]');
    await check("!document.querySelector('.mx-row') && document.body.innerText.includes('暂无收藏邮件')");
    console.log('Live Favorites: immediate star, immediate cross-folder membership, failed mutation rollback, and confirmed unstar passed.');
    break regression;
  }

  if (readerCsp) {
    await openLetter();
    assert.ok(cspDocuments > 0, 'Production-equivalent CSP must be present');
    assert.equal(await evaluate(style('.letter', 'backgroundColor')), 'rgb(255, 255, 255)');
    assert.equal(await evaluate(style('.letter', 'borderTopWidth')), '1px');
    assert.equal(await evaluate(style('#mail-preheader', 'display')), 'none');
    assert.equal(await evaluate(style('.hero td', 'color')), 'rgb(26, 115, 232)');
    assert.equal(await evaluate(style('.hero td', 'backgroundColor')), 'rgb(241, 237, 229)');
    assert.equal(await evaluate(style('.hero td', 'backgroundImage')), 'none');
    assert.equal(await evaluate(style('.hero td', 'fontSize')), '24px');
    assert.equal(await evaluate(reader + '.textContent.includes("Fixture document title only")'), false);
    assert.equal(await evaluate('!!' + select('img[alt=hero]')), false);
    await call('Emulation.setDeviceMetricsOverride', { width: 540, height: 900, deviceScaleFactor: 1, mobile: false });
    await check(style('.hero td', 'fontSize') + ' === "18px"');
    assert.deepEqual(await evaluate('window.legacyImageWrites'), [], 'Incoming remote image must remain withheld before consent');
    await evaluate("sessionStorage.setItem('reader-sent','yes')");
    await openLetter();
    await check('window.legacyImageWrites.length > 0');
    assert.deepEqual([...new Set(await evaluate('window.legacyImageWrites'))], ['https://cdn.getrich-check.com/legacy-footer.png']);
    console.log('Strict CSP: hidden preheader, table styling, responsive rules and consent-aware HTTPS upgrade passed. CSS image and legacy trackers blocked.');
    break regression;
  }
  if (replyLayout) {
    if (coldReplyLayout) {
      await openPath('/app/mail');
      await click('.mx-row');
      await check('typeof window.releaseMessageBody === "function"');
    } else {
      await openLetter();
    }
    const quickReply = '.mx-thread-reply-prompt';
    const modal = '.mx-mail-compose-dialog[data-open]';
    await check(`!!document.querySelector('${quickReply} .cx-avatar')`);
    assert.match(await evaluate(`document.querySelector('${quickReply}').getAttribute('aria-label')`), /first@example\.test/);
    // Capture every laid-out frame from the click through lazy editor mounting
    // and the held authoritative original. Both paths must reserve the same
    // quote/action row; no forced modal height or timing threshold is involved.
    await evaluate(`
      window.replyLayoutFrames=[]; window.replyLayoutDone=false;
      const sample=()=>{
        if(window.replyLayoutDone)return;
        const dialog=document.querySelector('${modal}');
        const body=dialog?.querySelector('.mx-compose-edit-area');
        const footer=dialog?.querySelector('.mx-compose-footer');
        if(dialog&&body&&footer){
          const rect=dialog.getBoundingClientRect();
          const edit=body.getBoundingClientRect();
          window.replyLayoutFrames.push({
            height:rect.height,top:rect.top,editHeight:edit.height,editTop:edit.top,
            footerTop:footer.getBoundingClientRect().top,
            editorReady:Boolean(body.querySelector('[contenteditable=true]')),
            sourcePending:Boolean(dialog.querySelector('.mx-compose-source-status')),
          });
        }
        requestAnimationFrame(sample);
      }; requestAnimationFrame(sample);
    `);
    await click(quickReply);
    await check(`Boolean(document.querySelector('${modal} [contenteditable=true]')) && typeof window.releaseComposeFixture==='function'`);
    await check(`document.querySelector('${modal} .mx-compose-source-status')?.textContent.includes('${coldReplyLayout ? '正在读取原邮件' : '正在核实原邮件'}')`);
    assert.ok(await evaluate(`document.querySelector('${modal} .mx-compose-addresses')?.textContent.includes('reply@example.test')`), 'Reader metadata must seed addressing while the source is still held');
    if (coldReplyLayout) {
      assert.equal(await evaluate(`Boolean(document.querySelector('${modal} .mx-mail-quote-toggle'))`), false, 'Metadata alone must not render a quote');
    }
    assert.equal(await evaluate(`document.querySelector('${modal} button[type=submit]').disabled`), true);
    await wait(150);
    await evaluate('window.releaseComposeFixture()');
    await check(`document.querySelector('${modal}')?.textContent.includes('不附加原文')`);
    await wait(150);
    const frames=await evaluate('window.replyLayoutDone=true;window.replyLayoutFrames');
    assert.equal(await evaluate('window.signatureSends.length'), 0);
    assert.ok(frames.some(f=>f.sourcePending&&f.editorReady) && frames.some(f=>!f.sourcePending&&f.editorReady));
    for(const field of ['height','top','editHeight','editTop','footerTop']){
      const values=frames.map(f=>f[field]);
      assert.ok(Math.max(...values)-Math.min(...values)<=1,`Reply composer ${field} jumped: ${JSON.stringify([...new Set(values)])}`);
    }
    console.log(`Verified reply layout (${coldReplyLayout ? 'cold source' : 'reader preview'}), ${frames.length} frames, height ${frames[0].height}px, mailbox avatar and label; editor and footer remain stationary.`);
    break regression;
  }
  if (process.argv.includes('--async-compose-source')) {
    const modal = '.mx-mail-compose-dialog[data-open]';
    const editor = modal + ' [contenteditable=true]';
    const openCompose = async (action) => {
      await openLetter();
      await click('[data-mail-action=' + action + ']:not(:disabled)');
      await check(`Boolean(document.querySelector('${editor}')) && typeof window.releaseComposeFixture === 'function'`);
      assert.equal(await evaluate(`document.querySelector('${modal} button[type=submit]').disabled`), true);
    };
    await openCompose('reply');
    // The visible reader body is available before the authority response.
    await click(modal + ' button[aria-label="显示引用文本"]');
    await check(`document.querySelector('${modal} .mx-provider-message')?.textContent.includes('Full content')`);
    assert.equal(await evaluate(`document.querySelector('${modal} button[type=submit]').disabled`), true);
    await evaluate(`document.querySelector('${editor}').focus()`);
    await call('Input.insertText', {text:'Typed before original verified'});
    await evaluate(`document.querySelector('${modal} input[aria-label=收件人]').focus()`);
    await call('Input.insertText', {text:'edited@example.test'});
    await call('Input.dispatchKeyEvent', {type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
    await check(`document.querySelector('${modal} .mx-compose-addresses')?.textContent.includes('edited@example.test')`);
    await wait(650);
    assert.equal(await evaluate(`new Promise(resolve => {
      const req = indexedDB.open('getrich-mail-drafts');
      req.onsuccess = () => {
        const db=req.result;
        if(!db.objectStoreNames.contains('drafts')){db.close();resolve(0);return;}
        const count=db.transaction('drafts').objectStore('drafts').count();
        count.onsuccess=()=>{db.close();resolve(count.result);};
      };
    })`),0);
    await evaluate('window.composeFixtureFails=true; window.releaseComposeFixture()');
    await check(`[...document.querySelectorAll('${modal} button')].some(b=>b.textContent.trim()==='重试')`);
    await evaluate(`window.composeFixtureFails=false; window.composeGateReleased=false; delete window.releaseComposeFixture;
      [...document.querySelectorAll('${modal} button')].find(b=>b.textContent.trim()==='重试').click()`);
    await check('typeof window.releaseComposeFixture === "function"');
    await click(modal + ' button[aria-label="关闭"]');
    const confirmation = '[role=alertdialog][data-open]';
    await check(`document.querySelector('${confirmation}')?.textContent.includes('放弃本次编辑？')`);
    await evaluate('window.releaseComposeFixture()');
    await check(`document.querySelector('${modal}')?.textContent.includes('不附加原文')`);
    await check(`document.querySelector('${modal} .mx-provider-message')?.textContent.includes('Verified original tail')`);
    const dialogText = await evaluate(`document.querySelector('${confirmation}').textContent`);
    assert.match(dialogText, /放弃本次编辑？/);
    assert.doesNotMatch(dialogText, /保存草稿/);
    await evaluate(`[...document.querySelectorAll('${confirmation} button')].find(b=>b.textContent.trim()==='继续编辑').click()`);
    await check(`!document.querySelector('${modal} button[type=submit]').disabled`);
    assert.match(await evaluate(`document.querySelector('${editor}').innerText`), /Typed before original verified/);
    assert.match(await evaluate(`document.querySelector('${modal} .mx-compose-addresses').textContent`), /edited@example\.test/, 'Late verified addressing must retain the user edit');
    assert.equal(await evaluate('window.signatureSends.length'),0);
    const verifiedReads = await evaluate('window.composeReads');
    await click(modal + ' button[aria-label="关闭"]');
    await check(`!document.querySelector('${modal}')`);
    await evaluate('window.composeGateReleased=false; delete window.releaseComposeFixture');
    await click('[data-mail-action=reply]:not(:disabled)');
    await check(`Boolean(document.querySelector('${editor}')) && document.querySelector('${modal}').textContent.includes('不附加原文')`);
    await click(modal + ' button[aria-label="显示引用文本"]');
    await check(`document.querySelector('${modal} .mx-provider-message')?.textContent.includes('Verified original tail')`);
    assert.equal(await evaluate('window.composeReads'), verifiedReads, 'reopening the same reply must not request a fresh original again');
    assert.equal(await evaluate('typeof window.releaseComposeFixture'), 'undefined');
    await click(modal + ' button[aria-label="关闭"]');
    await check(`!document.querySelector('${modal}')`);
    console.log('Reply reused visible reader content before source confirmation; no premature draft/send; retry preserved body; closing and reopening reused the verified source with zero additional requests.');

    await openCompose('forward');
    await evaluate('window.releaseComposeFixture(); window.holdForwardAttachment=true');
    await check(`Boolean(document.querySelector('${modal} input[aria-label=收件人]'))`);
    await evaluate(`document.querySelector('${modal} input[aria-label=收件人]').focus()`);
    await call('Input.insertText', {text:'recipient@example.test'});
    await call('Input.dispatchKeyEvent', {type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
    await evaluate(`document.querySelector('${editor}').focus()`);
    await call('Input.insertText',{text:'Forward while attachment is held'});
    await click(modal + ' button[type=submit]:not(:disabled)');
    await check('window.forwardGated === 2');
    const cancel=`[...document.querySelectorAll('${modal} button')].find(b=>b.textContent.trim()==='取消准备')`;
    await check(`Boolean(${cancel}) && !${cancel}.closest('[inert], fieldset[disabled]')`);
    await evaluate(cancel+'.click()');
    await check('window.forwardAborted === 2');
    await check(`document.querySelector('${modal}')?.innerText.includes('已取消准备附件，邮件未发送')`);
    assert.equal(await evaluate('window.signatureSends.length'),0);
    assert.match(await evaluate(`document.querySelector('${editor}').innerText`), /Forward while attachment is held/);
    console.log('Forward preparation progress was actionable; cancel aborted the held attachment without sending or losing edits.');
    break regression;
  }
  if (process.argv.includes('--crm-link-on-demand')) {
    await openPath('/app/mail');
    await click('.mx-row');
    await click('button[aria-label="联系人信息"]');
    await check('window.crmIdentityReads > 0');
    for (const title of ['联系人备注', '历史沟通记录', '招财 AI', '联系人信息']) {
      await click(`[data-slot=right-context-toolbar] button[aria-label="${title}"]`);
      await check(`document.querySelector('[data-slot=context-panel] header h2')?.textContent.trim() === ${JSON.stringify(title)}`);
      await assertContextPanelHeader(evaluate, '.mx-main > .mx-toolbar', title);
    }
    assert.equal(await evaluate('window.crmSnapshotReads || 0'), 0, 'reading the contact must use exact lookup, not the CRM snapshot');
    const button = (title) => `[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(title)})`;
    await check(`Boolean(${button('关联')})`);
    assert.equal(await evaluate('Boolean(window.releaseCrmDirectory || window.connectionReads)'), false);
    assert.equal(await evaluate('document.querySelector("[aria-label=联系人资料]").innerText.match(/新建客户|未关联|关联已有客户/)'), null);
    const group = 'document.querySelector("[aria-label=联系人资料] [data-slot=collapsible-trigger]")';
    await evaluate(group+'.click()');
    await check(group+'.getAttribute("aria-expanded")==="false"');
    await evaluate(group+'.click()');
    const methods = 'document.querySelectorAll("[aria-label=联系人资料] [data-slot=collapsible-trigger]")[1]';
    await evaluate(methods+'.click()');
    await check(methods+'.getAttribute("aria-expanded")==="false"');
    await evaluate(button('关联') + '.click()');
    await check(methods+'.getAttribute("aria-expanded")==="true"');
    await check('typeof window.releaseCrmDirectory === "function"');
    await check('!!document.querySelector("[aria-label=正在读取联系人]")');
    await evaluate('window.releaseCrmDirectory()');
    await check('document.body.innerText.includes("其他联系人")');
    for (const channel of ['instagram','facebook']) {
      await click('[role=checkbox][aria-label*="'+channel+'.studio"]');
    }
    await evaluate(button('确认关联') + '.click()');
    await check('document.querySelector("[role=dialog] [role=alert]")?.innerText.includes("归属冲突")');
    assert.equal(await evaluate('document.querySelectorAll("[role=dialog] [role=checkbox][aria-checked=true]").length'), 2);
    await evaluate(button('确认关联') + '.click()');
    await check('window.crmLinked?.anchor.externalValue === "sender@example.test" && window.crmLinked.anchor.channel === "email"');
    assert.deepEqual(await evaluate('window.crmLinked.add.map(i=>[i.channel,i.externalValue,i.identityScope===("meta:"+i.integrationAccountId)]).sort()'),
      [['facebook','peer',true],['instagram','peer',true]]);
    const recent = 'document.querySelector("nav[aria-label=最近往来]")';
    await check(recent+'?.innerText.includes("打样 facebook") && '+recent+'?.innerText.includes("打样 instagram") && '+recent+'?.innerText.includes("确认纸张")');
    await click('button[aria-label=按渠道筛选往来]');
    await click('[role=menuitemradio][data-glide-row=Instagram]');
    await check(recent+'.innerText.includes("打样 instagram") && !'+recent+'.innerText.includes("打样 facebook")');
    await evaluate(button('查看详情') + '.click()');
    await check('location.pathname.includes("/contacts/") && '+recent+'?.innerText.includes("打样 facebook")');
    await check(`Boolean(${button('返回邮件')})`);
    assert.equal(await evaluate('window.crmSnapshotReads || 0'), 0, 'no CRM directory load when linking or reading an individual');
    await evaluate('[...'+recent+'.querySelectorAll("button")].find(b=>b.textContent.includes("打样 facebook")).click()');
    await check('location.pathname === "/app/chat" && new URLSearchParams(location.search).get("conversation")==="00000000-0000-4000-8000-000000000004:peer"');
    await check('Boolean(document.querySelector(".cx-visitor"))');
    if (!await evaluate('!!document.querySelector("[aria-label=联系人资料]")')) {
      await click('button[aria-label=联系人信息]');
    }
    await check('document.querySelector("[aria-label=对话信息]") && '+recent+'?.innerText.includes("确认纸张") && '+recent+'?.innerText.includes("打样 instagram")');
    await check(recent+'.querySelector("[aria-current=page]")?.innerText.includes("打样 facebook")');
    await evaluate('[...'+recent+'.querySelectorAll("button")].find(b=>b.textContent.includes("确认纸张")).click()');
    await check('location.pathname === "/app/mail" && new URLSearchParams(location.search).get("thread")==='+JSON.stringify(threadId)+' && !!document.querySelector(".mx-thread-trigger")');
    console.log('Contact lookup, multi-channel linking, collapse, filter, independent detail and scoped conversation navigation passed.');
    break regression;
  }

  if (bodyBeforeMedia) {
    await openPath('/app/mail');
    await click('.mx-row');
    await check("document.querySelector('.mx-thread-trigger')?.getAttribute('aria-expanded')==='true'");
    await check(reader + "?.textContent.includes('Full content')");
    await check("typeof window.releaseFixtureImage['logo@example.test'] === 'function'");
    await check("typeof window.releaseFixtureImage['extra+0@fixture.test'] === 'function'");
    assert.equal(await evaluate("window.cidRequests.includes('quoted@fixture.test')"), false);
    assert.deepEqual(await evaluate('window.textReadyForCid'), [true, true]);
    await evaluate(`(() => {
      const root = ${reader};
      const text = [...root.querySelectorAll('p')].find(p=>p.textContent==='Full content').firstChild;
      window.fixtureVisibleText = text;
      window.fixtureBodyTablesBuilt = 0;
      const create = Document.prototype.createElement;
      Document.prototype.createElement = function(tag, ...args) {
        if (String(tag).toLowerCase() === 'table') window.fixtureBodyTablesBuilt++;
        return create.call(this, tag, ...args);
      };
      const shadowSelection = root.getSelection();
      const range = document.createRange(); range.selectNodeContents(text);
      shadowSelection.removeAllRanges(); shadowSelection.addRange(range);
      window.releaseFixtureImage['extra+0@fixture.test'](404);
    })()`);
    await check(reader + "?.textContent.includes('图片加载失败（inline-extra-0）')");
    await check("window.cidRequests.includes('extra+1@fixture.test')");
    assert.equal(await evaluate("window.fixtureVisibleText.isConnected"), true, 'bad image must not replace the text DOM');
    assert.equal(await evaluate(reader + "?.getSelection().toString()"), 'Full content', 'text selection survives media updates');
    assert.equal(await evaluate("window.cidRequests.includes('quoted@fixture.test')"), false);
    await evaluate("window.releaseFixtureImage['logo@example.test'](200)");
    await check(select('img[alt=Logo]') + '?.naturalWidth===1');
    assert.equal(await evaluate("window.fixtureVisibleText.isConnected"), true, 'a successful image only patches its slot');
    assert.equal(await evaluate('window.fixtureBodyTablesBuilt'), 0, 'CID results must not sanitize or copy the mail layout again');
    await click('button[aria-label="显示引用文本"]');
    await check("window.cidRequests.includes('quoted@fixture.test')");
    assert.equal(await evaluate("window.fixtureVisibleText.isConnected"), true, 'quote disclosure does not replace visible text');
    assert.ok((await evaluate('window.textReadyForCid')).every(Boolean));
    console.log('Reader body first: text present before requests, delayed/broken images stay independent, text selection and quote consent preserved.');
    break regression;
  }

  if (process.argv.includes('--staged-quotes-only')) {
    await openPath('/');
    const mediaRequests = [];
    ws.addEventListener('message', ({ data }) => {
      const event = JSON.parse(data);
      if (event.method === 'Network.requestWillBeSent' &&
        event.params.request.url.startsWith('https://cdn.getrich-check.com/')) {
        mediaRequests.push(event.params.request.url);
      }
    });
    const results = await evaluate(`(async () => {
      const { parseMailReaderSource, prepareMailReaderPart, mailReaderPartInlineRefs } =
        await import('/src/features/mail/mail-reader-document.ts');
      const pixel='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=';
      const body='<html><head><style>.current {color:red}</style></head><body>'+
        '<div class="current"><blockquote>Editorial quote</blockquote><p>Visible reply</p>'+
        '<img src="CID:primary%40example.test" alt="Primary" width="40" height="20">'+
        '<img src="'+pixel+'" alt="Embedded" width="40" height="20">'+
        '<img src="https://cdn.getrich-check.com/current.png" alt="Remote"></div>'+
        '<div class="gmail_quote"><blockquote type="cite"><p>Historical context</p>'+
        '<style>.old {font-weight:bold}</style>'+
        '<div>'+Array.from({length: 1000}, () => '<code class="old">History-Only</code>').join('')+'</div>'+
        '<img src="CID:past%40example.test" alt="Historical">'+
        '<img src="https://cdn.getrich-check.com/history.png" alt="Remote history">'+
        '<script>globalThis.__historyRan=true</script><a href="javascript:alert(1)">Unsafe link</a>'+
        '</blockquote></div><p>Trailing current text</p></body></html>';
      const pendingInlineIds=['primary@example.test','past@example.test'];
      const nativeCreate=Document.prototype.createElement;
      const nativeParse=DOMParser.prototype.parseFromString;
      let parsed=0, madeCode=0;
      DOMParser.prototype.parseFromString=function(...args){ parsed++; return nativeParse.apply(this,args); };
      Document.prototype.createElement=function(...args){ if(args[0].toLowerCase()==='code') madeCode++; return nativeCreate.apply(this,args); };
      try {
        const source=parseMailReaderSource(body);
        const before=prepareMailReaderPart(source,'visible',{allowInlineData:false,pendingInlineIds});
        const countBefore={parsed,madeCode};
        const history=prepareMailReaderPart(source,'history',{pendingInlineIds});
        const countAfter={parsed,madeCode};
        const enabled=prepareMailReaderPart(source,'visible',{
          remoteImages:true, inlineImages:{'primary@example.test':pixel}, pendingInlineIds,
        });
        const keys=(value)=>[...value.content.querySelectorAll('[data-mail-media-key]')].map(el=>el.dataset.mailMediaKey);
        const split=(html)=>{
          const parsed=parseMailReaderSource(html);
          return [
            parsed.hasHistory,
            prepareMailReaderPart(parsed,'visible').content.textContent,
            prepareMailReaderPart(parsed,'history')?.content.textContent ?? null,
          ];
        };
        return {
          countBefore,countAfter,hasHistory:source.hasHistory,
          beforeText:before.content.textContent,
          beforeImages:before.content.querySelectorAll('img').length,
          inline:mailReaderPartInlineRefs(before.inlineIds,pendingInlineIds),
          historyInline:mailReaderPartInlineRefs(history.inlineIds,pendingInlineIds),
          historyMedia:history.content.querySelectorAll('img').length,
          noUnsafe:!history.content.querySelector('script,[href^=javascript]')&&!globalThis.__historyRan,
          lazyCss:!before.css.includes('.old')&&history.css.includes('.old'),
          stableMedia:JSON.stringify(keys(before))===JSON.stringify(keys(enabled)),
          cidSlots:[...before.content.querySelectorAll('[data-mail-inline-ref]')].map(el=>el.dataset.mailInlineRef),
          hydratedImages:[...enabled.content.querySelectorAll('img')].map(el=>el.alt),
          cases:[
            split('<blockquote type="cite">Only real content</blockquote>'),
            split('<img src="https://cdn.getrich-check.com/open.gif"><blockquote type="cite">Only after blocked tracker</blockquote>'),
            split('<p>New</p><blockquote>Editorial</blockquote>'),
            split('<p>New</p><blockquote type="cite"><script>hidden only</script></blockquote>'),
            split('<p>New</p><div id="divRplyFwdMsg">From:</div><p>Prior body</p>'),
          ],
        };
      } finally {
        Document.prototype.createElement=nativeCreate;
        DOMParser.prototype.parseFromString=nativeParse;
      }
    })()`);
    assert.deepEqual(results, {
      countBefore: { parsed: 1, madeCode: 0 }, countAfter: { parsed: 1, madeCode: 1000 },
      hasHistory: true, beforeText: 'Editorial quoteVisible replyTrailing current text', beforeImages: 0,
      inline: ['primary@example.test'], historyInline: ['past@example.test'], historyMedia: 0,
      noUnsafe: true, lazyCss: true, stableMedia: true, cidSlots: ['primary@example.test'],
      hydratedImages: ['Primary', 'Embedded', 'Remote'],
      cases: [
        [false, 'Only real content', null],
        [false, 'Only after blocked tracker', null],
        [false, 'NewEditorial', null],
        [false, 'New', null],
        [true, 'New', 'From:Prior body'],
      ],
    });
    assert.deepEqual(mediaRequests, [], 'Detached parsing/preparation must not request external images');
    console.log('Verified one inert parse, no historical formatting until requested, separate CID discovery, preserved quote-only and editorial content, and stable deferred media slots.');
    break regression;
  }
  if (process.argv.includes('--quote-only-inline')) {
    await openPath('/app/mail');
    await check(
      'document.readyState==="complete" && Boolean(document.querySelector("#root > *")) && location.origin===' +
        JSON.stringify(origin.origin),
    );
    const result = await evaluate(`(async()=>{
      const {prepareMailReaderDocument,mailReaderInlineRefs}=await import('/src/features/mail/mail-reader-document.ts');
      const {buildMailOriginalQuote}=await import('/src/features/mail/mail-original-quote.ts');
      const image='<img src="cid:proof@example.test" alt="proof"><img alt="external" src="https://cdn.getrich-check.com/quote-only-proof.png">';
      const cid=['proof@example.test'];
      const original={from:[],to:[],cc:[],subject:'Proof',timestamp:1720000000,inlineIds:cid,body:'<p>Text</p><img src="data:image/png;base64,AAAA">'};
      const simplified=(body)=> {
        const prepared=prepareMailReaderDocument(body,{remoteImages:true,remoteHistoryImages:false});
        return [!!prepared.history,mailReaderInlineRefs(body,cid,false),mailReaderInlineRefs(body,cid,true),!!prepared.content.querySelector('img[alt="external"]')];
      };
      const quote='<blockquote type="cite">See proof '+image+'</blockquote>';
      const outlook='<div id="divRplyFwdMsg">From: Customer</div><div>'+image+'</div>';
      return {
        primary:simplified(quote), collapsed:simplified('<p>Reply</p>'+quote),
        outlook:simplified(outlook), outlookCollapsed:simplified('<p>Reply</p>'+outlook),
        embeddedForward:buildMailOriginalQuote(original,'forward').unsupportedEmbeddedImage,
        embeddedReply:buildMailOriginalQuote(original,'reply').unsupportedEmbeddedImage,
      };
    })()`);
    assert.deepEqual(result, {
      primary:[false,['proof@example.test'],['proof@example.test'],true],
      collapsed:[true,[],['proof@example.test'],false],
      outlook:[false,['proof@example.test'],['proof@example.test'],true],
      outlookCollapsed:[true,[],['proof@example.test'],false],
      embeddedForward:true,embeddedReply:false,
    });
    console.log('Quote-only Apple/Outlook media remains visible; real quotes defer; embedded-forward limitation is explicit.');
    break regression;
  }
  if (process.argv.includes('--translation-only')) {
    const settings = '#mail-translation';
    const translationSwitch = '[role="switch"][aria-label="开启邮件翻译"]';
    const visibleTranslation = `document.querySelector('[aria-label="邮件译文"]')`;
    const translationToggle = 'button[aria-label="显示译文"]';
    const sourceToggle = 'button[aria-label="显示原文"]';
    const checkText = (text) => check('document.body.innerText.includes(' + JSON.stringify(text) + ')');
    const choose = async (label, value) => {
      await click(`button[aria-label^="${label}："]`);
      const option = `[...document.querySelectorAll('[role=menuitemradio]')].find(el=>el.textContent.trim()===${JSON.stringify(value)})`;
      await check(`!!(${option})`);
      await evaluate(`(${option}).click()`);
    };
    await openPath('/app/settings/mail');
    await check(`!!document.querySelector('${settings}')`);
    await click(`${translationSwitch}:not([data-disabled])`);
    await check("window.savedTranslationPreferences?.enabled===true");
    await choose('翻译服务', 'AI 翻译（OpenAI）');
    await check("window.savedTranslationPreferences?.provider==='ai'");
    await choose('翻译方式', '自动翻译');
    await check("window.savedTranslationPreferences?.mode==='automatic'");
    await choose('目标语言', '日本語');
    await check("window.savedTranslationPreferences?.targetLanguage==='ja'");
    await evaluate('window.translationPreferenceFailure=true');
    await click(`${translationSwitch}:not([data-disabled])`);
    await checkText('未能确认邮件翻译设置已保存');
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(translationSwitch)}).getAttribute('aria-checked')`), 'true');
    await evaluate('window.translationPreferenceFailure=false; window.holdTranslationPreference=true');
    await choose('目标语言', 'English');
    await check('typeof window.releaseTranslationPreference==="function"');
    const navigate = (path) => evaluate(`history.pushState(null,'',${JSON.stringify(path)}); window.dispatchEvent(new Event('workspace:navigate'))`);
    await navigate('/app/settings/account');
    await check(`!document.querySelector('${settings}')`);
    await navigate('/app/settings/mail');
    await check(`!!document.querySelector(${JSON.stringify(translationSwitch + '[data-disabled]')})`);
    await evaluate('window.releaseTranslationPreference()');
    await check('!!document.querySelector(\'button[aria-label="目标语言：English"]\')');
    assert.equal(await evaluate('window.translationPreferenceAborted'), false);
    assert.equal(await evaluate('window.translationRequests.length'), 0, 'preferences do not translate mail');
    await evaluate("sessionStorage.setItem('reader-translation-state', JSON.stringify({status:'ready',translatedText:'预生成译文 <strong>纯文本</strong>'}))");
    await openLetter();
    await check('window.translationReads===1');
    assert.equal(await evaluate(`!!${visibleTranslation}`), false, 'mail opens in original');
    assert.match(await evaluate(reader + '.textContent'), /Full content/);
    await click(translationToggle);
    await check(`${visibleTranslation}?.textContent==='预生成译文 <strong>纯文本</strong>'`);
    assert.equal(await evaluate(`!!${visibleTranslation}?.querySelector('strong')`), false, 'translation renders as text');
    assert.equal(await evaluate('window.translationRequests.length'), 0, 'prepared translation used no provider POST');
    assert.equal(await evaluate(reader + ".host.parentElement.hidden"), true);
    assert.equal(await evaluate("!!document.querySelector('.mx-file-chips, .mail-attachment-gallery')"), true, 'attachments remain available');
    await click(sourceToggle);
    assert.equal(await evaluate(reader + ".host.parentElement.hidden"), false);
    await click(translationToggle);
    const retry = "[...document.querySelectorAll('button')].find(x => x.textContent.trim()==='重新翻译')";
    await evaluate(`(${retry}).click()`);
    await checkText('正在翻译，原文仍可查看。');
    await check("window.translationState?.status==='pending'");
    await evaluate("window.translationState={status:'failed',translatedText:'预生成译文 <strong>纯文本</strong>',errorCode:'rate_limited'}");
    await checkText('翻译服务暂时达到限额，请稍后重试。');
    assert.match(await evaluate(`${visibleTranslation}.textContent`), /预生成译文/);
    assert.deepEqual(await evaluate('window.translationRequests'), [{accountId,threadId,messageId,retry:true}]);
    await evaluate("window.holdTranslation=true");
    await evaluate(`(${retry}).click()`);
    await check('typeof window.releaseTranslation === "function"');
    await click('button[aria-label="返回列表"]');
    await check("!!document.querySelector('.mx-row') && window.translationWasAborted");
    await evaluate('window.releaseTranslation()');
    await click('.mx-row');
    await click('.mx-thread-trigger');
    await check(select('img[alt=Logo]') + '?.naturalWidth===1');
    assert.equal(await evaluate(`!!${visibleTranslation}`), false, 'reopen still shows original');
    assert.equal(await evaluate("document.body.innerText.includes('迟到译文')"), false);
    await evaluate("sessionStorage.removeItem('reader-translation-state'); sessionStorage.setItem('reader-translation-preferences', JSON.stringify({enabled:true,mode:'manual',provider:'google',targetLanguage:'zh-CN'}))");
    await openLetter();
    await check('window.translationReads===1');
    assert.equal(await evaluate('window.translationRequests.length'), 0, 'manual pre-read does not talk to provider');
    await click(translationToggle);
    await checkText('正在翻译，原文仍可查看。');
    await check("window.translationState?.status==='pending'");
    await evaluate("window.translationState={status:'ready',translatedText:'手动译文'}");
    await check(`${visibleTranslation}?.textContent==='手动译文'`);
    assert.deepEqual(await evaluate('window.translationRequests'), [{accountId,threadId,messageId,retry:false}]);
    console.log('Mail translation: settings save both providers and mode, pending settings write survives navigation, prepared read-only toggle, original first, scoped manual request, retained retry failure, aborted reader transition.');
    break regression;
  }

  if (process.argv.includes('--list-skeleton-only')) {
    await openPath('/app/mail');
    const loading = 'document.querySelector(\'[aria-label="正在读取邮件列表"]\')';
    await check('typeof window.releaseMailList === "function"');
    await check(`${loading}?.querySelectorAll('.mx-list-loading-row').length === 8`);
    const listLayout = (rowSelector) => `(() => {
      const list = document.querySelector('.mx-message-list');
      const pane = list.getBoundingClientRect();
      const heading = list.querySelector('[data-slot="workspace-list-header"]').getBoundingClientRect();
      const row = list.querySelector('${rowSelector}').getBoundingClientRect();
      return {
        headingInset: Math.round(heading.top - pane.top),
        headingHeight: Math.round(heading.height),
        rowGap: Math.round(row.top - heading.bottom),
        firstRowStart: Math.round(row.top - pane.top),
      };
    })()`;
    const resize = (width) => call('Emulation.setDeviceMetricsOverride', {
      width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const dimensions = {};
    for (const [width, headingInset] of [[1440, 14], [390, 8]]) {
      await resize(width);
      await check(`(() => {
        const list = ${loading};
        const rows = [...list.querySelectorAll('.mx-list-loading-row')];
        const widths = new Set(rows.map(row => row.lastElementChild.getBoundingClientRect().width));
        return list.getAttribute('aria-busy') === 'true' &&
          widths.size > 1 && rows.every(row =>
            row.childElementCount === 2 &&
            row.lastElementChild.getBoundingClientRect().right <= row.getBoundingClientRect().right + 1
          );
      })()`);
      const expected = { headingInset, headingHeight: 24, rowGap: 8, firstRowStart: headingInset + 24 + 8 };
      assert.deepEqual(await evaluate(listLayout('.mx-list-loading-row')), expected);
      dimensions[width] = expected;
    }
    await evaluate('window.releaseMailList()');
    await check(`!${loading} && !!document.querySelector('.mx-row')`);
    for (const width of [1440, 390]) {
      await resize(width);
      await check(`JSON.stringify(${listLayout('.mx-row-entry')}) === ${JSON.stringify(JSON.stringify(dimensions[width]))}`);
    }
    console.log('Mail list: eight responsive placeholders share first-row position with Mail and Chat records.', dimensions);
    break regression;
  }

  if (process.argv.includes('--optimistic-read-only')) {
    await openPath('/app/mail');
    await check("[...document.querySelectorAll('.mx-folder')].some(el=>el.textContent.trim().startsWith('废纸篓'))");
    await evaluate("[...document.querySelectorAll('.mx-folder')].find(el=>el.textContent.trim().startsWith('废纸篓')).click()");
    await check("!!document.querySelector('.mx-row.unread')");
    await click('.mx-row');
    await check("typeof window.resolveReadAck === 'function' && window.mailReadChecks.length===1");
    const readAction = "document.querySelector('[data-mail-action=unread]')?.getAttribute('aria-label')";
    await check(`${readAction}?.includes('标记为未读')`);
    await evaluate("window.resolveReadAck('denied')");
    await check(`${readAction}?.includes('标记为已读') && document.body.textContent.includes('未能标记为已读')`);
    await evaluate("[...document.querySelectorAll('.mx-folder')].find(el=>el.textContent.trim().startsWith('废纸篓')).click()");
    await check("!!document.querySelector('.mx-row.unread')");
    await click('.mx-row');
    await check("window.mailReadChecks.length===2");
    await check(`${readAction}?.includes('标记为未读')`);
    await evaluate("[...document.querySelectorAll('.mx-folder')].find(el=>el.textContent.trim().startsWith('废纸篓')).click()");
    await check("!!document.querySelector('.mx-row:not(.unread)')");
    await evaluate("window.resolveReadAck('ok')");
    await check("!!document.querySelector('.mx-row:not(.unread)')");
    console.log('Trash: visible mail becomes read before acknowledgment, rolls back on denial and remains read on a stale list.');
    break regression;
  }

  if (process.argv.includes('--visible-read-only')) {
    await openPath('/app/mail');
    await click('.mx-row');
    await check("document.querySelectorAll('.mx-thread-header').length===1");
    await check('window.mailReadPolled===0');
    const update = async (messages) => {
      const tick = await evaluate(`(() => {
        window.mailReadFixture=${JSON.stringify(messages)};
        window.mailReadTick=(window.mailReadTick ?? 0)+1;
        document.dispatchEvent(new Event('visibilitychange'));
        return window.mailReadTick;
      })()`);
      await check(`window.mailReadPolled===${tick}`);
    };
    const recent = 'a1'.repeat(32);
    const beyond = 'a2'.repeat(32);
    const ignoredOwn = 'a3'.repeat(32);
    const afterManual = 'a4'.repeat(32);
    const rows = [
      { id: ignoredOwn, unread: true, outgoing: true },
      { id: recent, unread: true },
      { id: beyond, unread: true },
    ];
    const header = (id) => `document.querySelector('.mx-thread-header[data-workspace-row="${id}"]')`;
    const offscreen = `.mx-thread-card:has([data-workspace-row="${beyond}"]) { margin-top: 170vh; }`;
    await evaluate(`Object.assign(document.head.appendChild(document.createElement('style')),{textContent:${JSON.stringify(offscreen)}})`);
    await update(rows);
    await check(`!!${header(recent)} && !!${header(beyond)}`);
    await evaluate(`${header(recent)}.scrollIntoView({block:'center'})`);
    await check(`${header(beyond)}.getBoundingClientRect().top>innerHeight`);
    await check('window.mailReadChecks.length===1');
    assert.deepEqual(await evaluate('window.mailReadChecks'), [{thread:threadId,unread:false,message:recent}]);
    await wait(200); // Let the unread acknowledgment and observer membership settle.
    const offscreenGeometryReads = await evaluate(`(async () => {
      const offscreen = ${header(beyond)};
      const viewport = offscreen.closest('.workspace-split-scroll');
      const getRect = offscreen.getBoundingClientRect.bind(offscreen);
      let reads = 0;
      offscreen.getBoundingClientRect = () => {
        if (new Error().stack?.includes('isMailHeaderVisible')) reads++;
        return getRect();
      };
      for (let frame = 0; frame < 4; frame++) {
        viewport.dispatchEvent(new Event('scroll'));
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }
      delete offscreen.getBoundingClientRect;
      return reads;
    })()`);
    // A coincident layout refresh may recheck once; scrolling must not
    // repeatedly scan an offscreen unread card on successive frames.
    assert.ok(offscreenGeometryReads <= 1, `offscreen geometry checked ${offscreenGeometryReads} times during four scroll frames`);
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'}); ${header(beyond)}.scrollIntoView({block:'center'}); document.dispatchEvent(new Event('visibilitychange'))`);
    await wait(400);
    assert.equal(await evaluate('window.mailReadChecks.length'),1,'background must not clear unread');
    await evaluate("delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange'))");
    await check('window.mailReadChecks.length===2');
    assert.deepEqual(await evaluate('window.mailReadChecks[1]'), {thread:threadId,unread:false,message:beyond});
    await update(rows.map((row) => ({...row,unread:false})));
    await check("document.querySelector('[data-mail-action=unread]')?.getAttribute('aria-label')?.includes('未读')");
    await click('[data-mail-action="unread"]');
    await check('window.mailReadChecks.length===3');
    assert.deepEqual(await evaluate('window.mailReadChecks[2]'), {thread:threadId,unread:true});
    await update([...rows,{id:afterManual,unread:true}]);
    await check(`!!${header(afterManual)}`);
    await evaluate(`${header(afterManual)}.scrollIntoView({block:'center'})`);
    await wait(450);
    assert.equal(await evaluate('window.mailReadChecks.length'),3,'manual unread overrides further auto-read within the visit');
    console.log('Visible-read: already open reader clears only each visible incoming message, ignores sent/offscreen/background entries and respects manual unread.');
    break regression;
  }

  if (process.argv.includes('--toolbar-only')) {
    await openPath('/app/mail');
    await click('.mx-row');
    for (const action of ['reply', 'forward', 'archive', 'trash', 'unread', 'popout']) {
      await check(`document.querySelector('[data-mail-action="${action}"]')?.disabled === false`);
    }
    await check(`document.querySelector('[data-mail-action="snooze"]')?.disabled === true`);
    const toolbar = await evaluate(`Array.from(document.querySelectorAll(
      '.mx-detail-actions [data-mail-action]'
    )).map((button) => ({
      action: button.dataset.mailAction,
      label: button.getAttribute('aria-label'),
    }))`);
    const expectedHintKeys = { archive: 'E', reply: 'R', forward: 'F' };
    // Reply and forward transition from disabled to enabled after the thread loads.
    for (const { action, label } of toolbar) {
      const selector = `[data-mail-action="${action}"]`;
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
      const point = await evaluate(`(() => {
        const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      })()`);
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
      const key = expectedHintKeys[action];
      await check(`Array.from(document.querySelectorAll('.mx-action-tip[data-open]')).some(
        (tip) => tip.firstChild?.textContent === ${JSON.stringify(label)}
          ${key ? `&& tip.querySelector('kbd')?.textContent === ${JSON.stringify(key)}` : ''}
          && tip.querySelector('[data-slot="tooltip-arrow"][data-side="top"]')?.getBoundingClientRect().width > 0
          && getComputedStyle(tip).backgroundColor === 'rgb(255, 255, 255)'
      )`);
    }
    assert.equal(await evaluate("document.body.innerText.includes('真实邮箱 · 只读')"), false);
    await click('[data-mail-action="unread"]');
    await check("window.threadActions.join(',')==='unread'");
    await click('[data-mail-action="archive"]');
    await check("window.threadActions.join(',')==='unread,archive' && !document.querySelector('.mx-thread-letter')");
    assert.equal(await evaluate('window.signatureSends.length'), 0);
    console.log('Mailbox toolbar: hover hints, authenticated capabilities, and mocked mark read and archive; no mail sent.');
    break regression;
  }

  if (process.argv.includes('--thread-middle-only')) {
    const reveal = '.mx-thread-middle-toggle';
    const cards = '.mx-thread-card';
    const route = '/app/mail?thread=' + threadId;
    const expectCollapsed = () => check(`document.querySelector('${reveal}')?.textContent.includes('显示 3 封隐藏邮件') &&
      document.querySelectorAll('${cards}').length===3`);
    const revealGroup = async () => {
      await click(reveal);
      await check(`!document.querySelector('${reveal}') && document.querySelectorAll('${cards}').length===6`);
      assert.equal(await evaluate("document.querySelector('.mx-thread-reader').textContent.includes('收起 3 封邮件')"), false);
    };
    await openPath(route);
    await expectCollapsed();
    await revealGroup();
    await click('.mx-thread-middle-cards .mx-thread-trigger');
    await check("document.querySelector('.mx-thread-middle-cards .mx-thread-trigger')?.getAttribute('aria-expanded')==='true'");
    await evaluate('window.threadRevealVisit = 1');
    await click('button[aria-label="返回列表"]');
    await click('.mx-row');
    await expectCollapsed();
    assert.equal(await evaluate('window.threadRevealVisit'), 1, 'Opening again must reset the group without reloading the page');
    await revealGroup();
    await call('Page.reload');
    await expectCollapsed();
    console.log('Thread history: one-way reveal, normal message disclosure, and reset on re-entry and reload.');
    break regression;
  }

  if (process.argv.includes('--draft-return-only')) {
    const modal = '.mx-mail-compose-dialog[data-open]';
    const editor = modal + ' .mx-compose-content';
    await openLetter();
    await click('[data-mail-action=reply]:not(:disabled)');
    await check(`Boolean(document.querySelector('${editor}')) && document.querySelector('${modal}')?.textContent.includes('不附加原文')`);
    await evaluate(`document.querySelector('${editor}').focus()`);
    await call('Input.insertText', {text:'Return to drafts fixture'});
    await click(modal + ' button[aria-label="关闭"]');
    await check(`!document.querySelector('${modal}') && !!document.querySelector('.mx-thread-trigger')`);
    await check("document.querySelector('.mx-thread-draft-card')?.textContent.includes('Return to drafts fixture')");
    for (const entry of ['toolbar','message']) {
      if (entry === 'toolbar') await click('[data-mail-action=reply]:not(:disabled)');
      else {
        await click('.mx-thread-card button[aria-label^="更多操作"]');
        await check("[...document.querySelectorAll('[role=menuitem]')].some(btn=>btn.textContent.trim()==='回复')");
        await evaluate("[...document.querySelectorAll('[role=menuitem]')].find(btn=>btn.textContent.trim()==='回复').click()");
      }
      await check(`document.querySelector('${editor}')?.textContent.includes('Return to drafts fixture')`);
      await click(modal + ' button[aria-label="关闭"]');
      await check(`!document.querySelector('${modal}') && document.querySelectorAll('.mx-thread-draft-card').length===1`);
    }
    await evaluate("[...document.querySelectorAll('.mx-folder')].find(el=>el.textContent.trim().startsWith('草稿')).click()");
    await check("document.querySelector('.mx-heading h1')?.textContent==='草稿' && document.querySelector('.mx-row')?.textContent.includes('Return to drafts fixture')");
    // Opening a saved reply navigates to its source conversation. Hold the
    // route lookup to reproduce a draft dialog over the detail skeleton.
    await evaluate('window.holdDraftThreadRoute=true');
    await click('.mx-row');
    await check(`window.draftThreadRouteStarted && document.querySelector('${editor}')?.textContent.includes('Return to drafts fixture')`);
    await click(modal + ' button[aria-label="关闭"]');
    await check(`!document.querySelector('${modal}') && location.search==='?tab=drafts' && document.querySelector('.mx-heading h1')?.textContent==='草稿' && document.querySelector('.mx-row')?.textContent.includes('Return to drafts fixture')`);
    // A late original route response must not leave the list or change its mailbox.
    await evaluate('window.holdDraftThreadRoute=false; window.releaseDraftThreadRoute()');
    await check("window.draftThreadRouteResolved && location.search==='?tab=drafts' && document.querySelector('.mx-heading h1')?.textContent==='草稿'");
    await click('.mx-row');
    await check(`document.querySelector('${editor}')?.textContent.includes('Return to drafts fixture') && !!document.querySelector('.mx-thread-trigger')`);
    await click(modal + ' button[aria-label="关闭"]');
    await check(`!document.querySelector('${modal}') && location.search==='?tab=drafts' && document.querySelector('.mx-heading h1')?.textContent==='草稿' && document.querySelector('.mx-row')?.textContent.includes('Return to drafts fixture')`);
    assert.equal(await evaluate('window.signatureSends.length'),0);
    // Simulate a merge: the displayed conversation keeps its id but the
    // selected message belongs to a different underlying provider thread.
    await evaluate("sessionStorage.setItem('merged-reply','yes')");
    await openLetter();
    const savedId = await evaluate(`(async () => {
      const {localMailDraftStore} = await import('/src/features/mail/local-mail-drafts.ts');
      const mailbox = '${accountId}';
      const store = localMailDraftStore('unread-qa@example.test',mailbox);
      const rows = await store.listIndex();
      if(rows.length!==1) throw Error('Reply created duplicate drafts');
      const saved = await store.get(rows[0].id);
      const original = saved.composer.original;
      const thread = '${deliveredThread}';
      const copy = (id,patch={}) => store.update(id,()=>({
        ...saved,id,composer:{...saved.composer,thread,localDraftId:id,...patch}
      }));
      await copy('forward',{kind:'forward'});
      await copy('other-message',{original:{...original,id:'e'.repeat(64)}});
      await copy('other-mailbox',{accountId:'b'.repeat(64)});
      await copy('temporary',{temporary:true});
      if(await store.findReply(thread,original.id)) throw Error('Wrong reply identity');
      await copy('submitting',{retryPayload:{requestKey:'synthetic'}});
      if(await store.findReply(thread,original.id)!=='pending') throw Error('Send intent opened for editing');
      for(const id of ['submitting','forward','other-message','other-mailbox','temporary']) await store.removeIf(id,()=>true);
      const file=new File(['sample'],'draft-proof.txt',{type:'text/plain'});
      await copy('merged',{replyMode:'replyAll',draftKind:'replyAll',draft:{...saved.composer.draft,
        to:'edited@example.test',signature:'<p>Retained signature</p>',files:[file.name],
        localAttachments:[{id:'proof',name:file.name,size:file.size,file}]}});
      await store.removeIf(saved.id,()=>true);
      return saved.id;
    })()`);
    assert.ok(savedId);
    await openPath('/app/mail');
    await check("!!document.querySelector('.mx-row .mx-list-draft-badge')");
    await click('.mx-row');
    await check("document.querySelectorAll('.mx-thread-draft-card').length===1 && document.querySelector('.mx-thread-draft-card').textContent.includes('Return to drafts fixture')");
    assert.equal(await evaluate("!!document.querySelector('.mx-thread-reply-prompt')"),false);
    await click('.mx-thread-draft-card');
    await check(`document.querySelector('${editor}')?.textContent.includes('Return to drafts fixture')`);
    assert.equal(await evaluate("new URL(location.href).searchParams.get('thread')"),threadId);
    await click(modal+' button[aria-label="关闭"]');
    await check(`!document.querySelector('${modal}') && document.querySelectorAll('.mx-thread-draft-card').length===1`);
    await click('[data-mail-action=reply]:not(:disabled)');
    await check(`document.querySelector('${editor}')?.textContent.includes('Return to drafts fixture')`);
    await check(`document.querySelector('${modal} .mx-compose-addresses')?.textContent.includes('edited@example.test')`);
    await check(`document.querySelector('${modal}')?.textContent.includes('draft-proof.txt')`);
    assert.equal(await evaluate("new URL(location.href).searchParams.get('thread')"),threadId);
    await evaluate(`document.querySelector('${editor}').focus()`);
    await call('Input.insertText',{text:'Stored edit'});
    await click(modal+' button[aria-label="关闭"]');
    await check(`!document.querySelector('${modal}')`);
    await evaluate(`(async () => {
      const {localMailDraftStore}=await import('/src/features/mail/local-mail-drafts.ts');
      const store=localMailDraftStore('unread-qa@example.test','${accountId}');
      const draft=await store.get('merged');
      const spec=draft.composer;
      if(!spec.draft.editorState.includes('Stored edit') || spec.replyMode!=='replyAll' ||
          spec.draft.signature!=='<p>Retained signature</p>' ||
          await spec.draft.localAttachments[0].file.text()!=='sample') throw Error('Draft fields lost');
      await store.update('second',()=>({...draft,id:'second',composer:{...spec,localDraftId:'second'}}));
    })()`);
    await click('[data-mail-action=reply]:not(:disabled)');
    await check("document.body.innerText.includes('多份回复草稿')");
    assert.equal(await evaluate(`!!document.querySelector('${modal}')`),false);
    // Another window can save a draft after this reader rendered its quick reply.
    await evaluate(`(async () => {
      const {localMailDraftStore}=await import('/src/features/mail/local-mail-drafts.ts');
      const store=localMailDraftStore('unread-qa@example.test','${accountId}');
      await store.removeIf('second',()=>true);
      const row=await store.get('merged');
      await store.update('merged',()=>({...row,temporary:true}));
    })()`);
    await openLetter();
    await check("!!document.querySelector('.mx-thread-reply-prompt')");
    await evaluate(`(async () => {
      const {localMailDraftStore}=await import('/src/features/mail/local-mail-drafts.ts');
      const store=localMailDraftStore('unread-qa@example.test','${accountId}');
      await store.update('merged',row=>({...row,temporary:false}));
    })()`);
    await click('.mx-thread-reply-prompt');
    await check(`document.querySelector('${editor}')?.textContent.includes('Stored edit')`);
    assert.equal(await evaluate("new URL(location.href).searchParams.get('thread')"),threadId);
    assert.equal(await evaluate('window.signatureSends.length'),0);
    console.log('Reply drafts: toolbar, message menu, Drafts list, merged quick reply, identity, restored fields and duplicate protection passed.');
    break regression;
  }

  if (process.argv.includes('--draft-optimistic-only')) {
    const modal = '.mx-mail-compose-dialog[data-open]';
    const title = 'Optimistic draft fixture';
    const deletion = 'button[aria-label="删除草稿：Optimistic draft fixture"]';
    await openPath('/app/mail');
    await click('.mx-write');
    await check(`!!document.querySelector('${modal} input[placeholder=主题]')`);
    await evaluate(`document.querySelector('${modal} input[placeholder=主题]').focus()`);
    await call('Input.insertText', { text: title });
    await click(modal + ' [aria-label="关闭"]');
    await check("[...document.querySelectorAll('button')].some(el=>el.textContent.trim()==='保存草稿')");
    await evaluate("[...document.querySelectorAll('button')].find(el=>el.textContent.trim()==='保存草稿').click()");
    await check(`!document.querySelector('${modal}')`);
    await evaluate("[...document.querySelectorAll('.mx-folder')].find(el=>el.textContent.trim().startsWith('草稿')).click()");
    await check(`!!document.querySelector(${JSON.stringify(deletion)})`);
    const checkbox = 'input[aria-label="选择邮件：Optimistic draft fixture"]';
    const selectedStyle = `getComputedStyle(document.querySelector(${JSON.stringify(checkbox)})?.closest('.mx-row-entry'), '::after').backgroundColor`;
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
    const idle = await evaluate(selectedStyle);
    const point = await evaluate(`(() => { const r=document.querySelector(${JSON.stringify(checkbox)}).getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await check(`${selectedStyle} !== ${JSON.stringify(idle)} && getComputedStyle(document.querySelector(${JSON.stringify(checkbox)})).opacity === '1'`);
    await click(checkbox);
    await check("!!document.querySelector('.mx-row-entry[data-selected=true]') && document.querySelector('[aria-label=批量草稿操作]').textContent.includes('已选择 1 项')");
    await evaluate("[...document.querySelectorAll('[aria-label=批量草稿操作] button')].find(el=>el.textContent==='清除').click()");
    await check("!document.querySelector('[aria-label=批量草稿操作]')");

    await evaluate(`(() => {
      const remove = IDBObjectStore.prototype.delete;
      window.draftTemporarilyGone=false;
      new MutationObserver(() => {
        if (!document.querySelector(${JSON.stringify(deletion)})) window.draftTemporarilyGone=true;
      }).observe(document.body,{childList:true,subtree:true});
      IDBObjectStore.prototype.delete = function(key) {
        const request=remove.call(this,key);
        if (this.name==='draft-index') {
          this.transaction.abort();
          IDBObjectStore.prototype.delete=remove;
        }
        return request;
      };
    })()`);
    await click(deletion);
    await check(`window.draftTemporarilyGone && !!document.querySelector(${JSON.stringify(deletion)}) &&
      document.body.textContent.includes('未能移除本机草稿')`);
    await click(checkbox);
    await evaluate("[...document.querySelectorAll('[aria-label=批量草稿操作] button')].find(el=>el.textContent==='删除所选草稿').click()");
    await check(`!document.querySelector(${JSON.stringify(checkbox)})`);
    await call('Page.reload');
    await check("document.body.textContent.includes('暂无草稿') || document.body.textContent.includes('没有草稿')");
    assert.equal(await evaluate('window.signatureSends.length'),0);
    console.log('Drafts: shared hover and selected styling, selectable rows, deletion rollback and bulk deletion surviving reload.');
    break regression;
  }

  if (scheduledSend) {
    const modal = '.mx-mail-compose-dialog[data-open]';
    const picker = '[data-mail-schedule-dialog][data-open]';
    const menu = modal + ' [aria-label=稍后发送]';
    const type = async (selector, text) => {
      await check(`!!document.querySelector('${modal} ${selector}')`);
      await evaluate(`document.querySelector('${modal} ${selector}').focus()`);
      await call('Input.insertText', { text });
    };
    await openLetter();
    if (!loseScheduledResponse) {
      // A separate app instance starts before the reservation. Only IndexedDB
      // and the mock server are shared, never the in-memory query cache.
      await evaluate(`(() => {
        const frame=document.createElement('iframe');
        frame.name='scheduled-peer';
        frame.src=location.href;
        frame.width='1200';
        frame.height='700';
        document.body.append(frame);
        window.peer=frame.contentWindow;
      })()`);
      await check("!!peer.document.querySelector('[data-mail-action=reply]:not(:disabled)')");
      assert.equal(await evaluate('peer.scheduledReads||0'),0);
    }
    await click('[data-mail-action=reply]:not(:disabled)');
    await type('[contenteditable=true]', 'Scheduled reply fixture');
    await check(`!!document.querySelector('${modal} button[type=submit]:not(:disabled)')`);
    await click(menu);
    await click('[role=menuitem][data-glide-row=custom]');
    await check(`!!document.querySelector('${picker} [data-type=minute] [role=option]')`);
    for (const [width, height] of [[960,650],[640,470],[390,520]]) {
      await call('Emulation.setDeviceMetricsOverride', {width,height,deviceScaleFactor:1,mobile:false});
      await check(`(async()=>{
        const el=document.querySelector('${picker}');
        await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
        const footer=el.querySelector('[data-slot=dialog-footer]').getBoundingClientRect();
        const rect=el.getBoundingClientRect();
        return rect.top>=0 && rect.left>=0 && rect.right<=innerWidth+1 && footer.bottom<=innerHeight &&
          [el,el.querySelector('.business-dialog'),el.querySelector('[data-slot=time-picker-panel]')]
          .every(node=>node.clientWidth>0 && node.scrollWidth<=node.clientWidth+1);
      })()`);
    }
    const previousAt = await evaluate(`document.querySelector('${picker} time').dateTime`);
    await click(picker + ' .rdp-button_next');
    await evaluate(`[...document.querySelectorAll('${picker} button[data-day]')].find(el=>el.textContent==='15').click()`);
    await evaluate(`[...document.querySelectorAll('${picker} [data-type=minute] [role=option]')].find(el=>el.textContent==='37').click()`);
    await check(`document.querySelector('${picker} time')?.textContent.includes('UTC+08:00')`);
    const at = await evaluate(`document.querySelector('${picker} time').dateTime`);
    const pickedDay = new Date(Date.parse(at) + 8 * 3_600_000);
    assert.equal(pickedDay.getUTCDate(), 15);
    assert.ok(Date.parse(at) > Date.parse(previousAt));
    assert.equal(pickedDay.getUTCMinutes(),37);
    await click(picker + ' [data-slot=dialog-footer] button:not([data-slot=dialog-close]):last-child');
    await check(`window.signatureSends.length===1 && window.scheduledReads && document.body.innerText.includes('已安排定时发送')`);
    const reply = await evaluate('window.signatureSends[0]');
    assert.equal(reply.kind,'reply');
    assert.equal(reply.scheduledAt,at);
    assert.equal(reply.delaySeconds,undefined);
    assert.match(reply.body,/Scheduled reply fixture/);
    assert.ok(reply.thread && reply.message);
    assert.equal(await evaluate("document.body.innerText.includes('Scheduled reply fixture')"),false,'No optimistic reply before due time');
    if (!loseScheduledResponse) {
      if (scheduledDesktop) {
        assert.equal(await evaluate('typeof peer.BroadcastChannel'),'undefined');
        await evaluate("peer.dispatchEvent(new peer.Event('focus'));peer.document.dispatchEvent(new peer.Event('visibilitychange',{bubbles:true}))");
      }
      await check('peer.scheduledReads>0');
      if (!scheduledDesktop) {
        await evaluate("peer.denyReservationCheck=true;peer.document.querySelector('[data-mail-action=reply]:not(:disabled)').click()");
        await check("peer.document.body.innerText.includes('暂时无法确认预约状态')");
        assert.equal(await evaluate(`!!peer.document.querySelector('${modal}')`),false,'A stale success cannot bypass revoked access');
        await evaluate('peer.denyReservationCheck=false');
      }
      await evaluate("peer.document.querySelector('[data-mail-action=reply]:not(:disabled)').click()");
      await check(`!!peer.document.querySelector('${modal} [contenteditable=true]')`);
      assert.doesNotMatch(await evaluate('peer.document.body.innerText'), /此草稿正在发送|Scheduled reply fixture/);
      assert.deepEqual(await evaluate('[peer.signatureSends.length,peer.replyStatusReads||0]'),[0,0]);
      await evaluate('peer.frameElement.remove()');
      console.log('Scheduled reply: previously opened peer starts a fresh reply without an individual status poll.');
    }
    await call('Emulation.setDeviceMetricsOverride', {width:1400,height:768,deviceScaleFactor:1,mobile:false});
    await click('.mx-write');
    await type('input[aria-label=收件人]', 'scheduled@example.test');
    for (const type of ['keyDown', 'keyUp']) {
      await call('Input.dispatchKeyEvent', {type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
    }
    await type('input[placeholder=主题]', 'Scheduled new fixture');
    await type('[contenteditable=true]', 'Scheduled new body');
    await check(`!!document.querySelector('${modal} button[type=submit]:not(:disabled)')`);
    await click(menu);
    await click('[role=menuitem][data-glide-row=tomorrow]');
    await check('window.signatureSends.length===2');
    const message = await evaluate('window.signatureSends[1]');
    assert.equal(message.kind,'new');
    assert.equal(message.delaySeconds,undefined);
    assert.match(message.scheduledAt,/T01:00:00\.000Z$/,'09:00 Asia/Shanghai even on a UTC device');
    assert.match(message.body,/Scheduled new body/);
    if (loseScheduledResponse) {
      await check("window.lostKeyChecked && JSON.parse(sessionStorage.getItem('scheduled-items')||'[]').length===2");
      assert.equal(await evaluate('window.lostKeyChecked'),message.requestKey);
    }
    await wait(900);
    assert.equal(await evaluate('window.replyStatusReads||0'),loseScheduledResponse?1:0,'No repeated status polls for future jobs');
    await click('[data-mail-action=reply]:not(:disabled)');
    await type('[contenteditable=true]', 'Separate unsent reply');
    const body = await evaluate(`document.querySelector('${modal} [contenteditable=true]').innerText`);
    assert.match(body, /Separate unsent reply/);
    assert.doesNotMatch(body, /Scheduled reply fixture/, 'A confirmed reservation is not an editable reply draft');
    assert.equal(await evaluate('window.signatureSends.length'),2);
    if (scheduledDesktop) {
      const calls = await evaluate('window.scheduledBridgeCalls');
      assert.equal(calls.filter(c => c === 'POST /api/mail/send').length, 2);
      assert.ok(calls.includes('GET /api/mail/scheduled'));
      console.log('Scheduled delivery: simulated desktop IPC submit and list verified.');
    }
    if (loseScheduledResponse) {
      await openPath('/app/mail?tab=scheduled');
      await check("window.scheduledReads && document.querySelectorAll('.mx-row').length===2 && document.body.innerText.includes('Scheduled new fixture')");
      await wait(900);
      assert.deepEqual(await evaluate('[window.signatureSends.length,window.replyStatusReads||0]'),[0,0]);
      console.log('Scheduled delivery: lost acknowledgment recovered by request key, both reservations survived reload without resubmission.');
    }
    console.log('Scheduled delivery: live reply and compose, configured timezone, 960/640/390px layout, no immediate send or optimistic reply.');
    break regression;
  }

  if (optimisticSent) {
    const modal = '.mx-mail-compose-dialog[data-open]';
    const enter = async () => {
      for (const type of ['keyDown', 'keyUp']) {
        await call('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      }
    };
    async function submit(subject) {
      await click('.mx-write');
      await check(`!!document.querySelector('${modal} input[aria-label=收件人]')`);
      await evaluate(`document.querySelector('${modal} input[aria-label=收件人]').focus()`);
      await call('Input.insertText', { text: 'receiver@example.test' });
      await enter();
      await evaluate(`document.querySelector('${modal} input[placeholder=主题]').focus()`);
      await call('Input.insertText', { text: subject });
      await check(`!!document.querySelector('${modal} [contenteditable=true]')`);
      await evaluate(`document.querySelector('${modal} [contenteditable=true]').focus()`);
      await call('Input.insertText', { text: 'Independent body' });
      await click(modal + ' button[type=submit]:not(:disabled)');
    }
    await openPath('/app/mail');
    await check("!!document.querySelector('.mx-row')");
    await evaluate("[...document.querySelectorAll('a,button')].find(el=>el.textContent.trim()==='已发送').click()");
    const pending = '[data-mail-row-key^="send-attempt:"]';
    await submit('New message optimistic fixture');
    await check(`!!window.releaseSentPost && document.querySelector('${pending}')?.textContent.includes('发送中')`);
    await evaluate('window.releaseSentPost()');
    await check(`document.querySelector('${pending}')?.textContent.includes('已受理')`);
    await evaluate('window.deliverSent=true');
    await check(`!!document.querySelector('[data-mail-row-key="${deliveredThread}"]') && !document.querySelector('${pending}')`);
    await submit('New failed message fixture');
    await check(`!!window.releaseSentPost && window.signatureSends.length===2 && document.querySelector('${pending}')?.textContent.includes('发送中')`);
    await evaluate('window.releaseSentPost()');
    await check(`document.querySelector('${pending}[data-mail-send-failure="未发送"]')?.textContent.includes('发送失败')`);
    assert.equal(await evaluate('window.signatureSends.length'), 2, 'Each user send submits only once');
    console.log('New send: immediate Sent row, read-only reconciliation, definite failure and one POST per message.');
    break regression;
  }

  if (replyReconcile) {
    await openLetter();
    await click('[data-mail-action=reply]:not(:disabled)');
    await click('.mx-mail-compose-dialog[data-open] .mx-compose-subject-toggle');
    await evaluate("const input=document.querySelector('.mx-mail-compose-dialog[data-open] input[placeholder=主题]'); input.focus(); input.select()");
    await call('Input.insertText', { text: 'Independent changed Subject' });
    const editor = '.mx-mail-compose-dialog[data-open] [contenteditable=true]';
    await check(`!!document.querySelector(${JSON.stringify(editor)})`);
    await evaluate(`document.querySelector(${JSON.stringify(editor)}).focus()`);
    await call('Input.insertText', { text: 'Reply with a screenshot' });
    await evaluate(`(() => {
      const transfer = new DataTransfer();
      transfer.setData('text/html', '<p><strong>Paste 你好 🎉</strong> <a href="https://example.test/proof">Proof</a><a href="javascript:alert(1)">Unsafe link label</a><script>unsafeScript()</script><img src="https://example.test/tracker.png"></p>');
      transfer.setData('text/plain', 'Paste 你好 🎉 Proof Unsafe link label');
      document.querySelector(${JSON.stringify(editor)}).dispatchEvent(new ClipboardEvent('paste', {
        clipboardData: transfer, bubbles: true, cancelable: true,
      }));
    })()`);
    await check(`document.querySelector('${editor}')?.textContent.includes('Paste 你好 🎉')`);
    assert.equal(await evaluate(`!!document.querySelector('${editor} script, ${editor} a[href^=javascript], ${editor} img')`), false);
    if (process.argv.includes('--beforeinput-paste')) {
      await evaluate(`(() => {
        const dataTransfer = new DataTransfer();
        dataTransfer.setData('text/html', '<p><em>Beforeinput paste</em><script>untrustedBeforeinput()</script></p>');
        dataTransfer.setData('text/plain', 'Beforeinput paste');
        document.querySelector(${JSON.stringify(editor)}).dispatchEvent(new InputEvent('beforeinput', {
          inputType: 'insertFromPaste', dataTransfer, bubbles: true, cancelable: true,
        }));
      })()`);
      await check(`document.querySelector('${editor}')?.textContent.includes('Beforeinput paste')`);
      assert.equal(await evaluate(`!!document.querySelector('${editor} script')`), false);
    }
    await evaluate(`(() => {
      const clipboardData=new DataTransfer();
      const canvas=document.createElement('canvas');
      canvas.width=1762; canvas.height=521;
      const paint=canvas.getContext('2d');
      paint.fillStyle='#1f4b54'; paint.fillRect(0,0,1762,521);
      paint.fillStyle='#fff'; paint.fillRect(870,0,15,521);
      window.originalReplyScreenshot=canvas.toDataURL('image/png');
      clipboardData.items.add(new File([Uint8Array.from(atob(window.originalReplyScreenshot.split(',')[1]), c=>c.charCodeAt(0))],
        'screenshot.png',{type:'image/png'}));
      document.querySelector(${JSON.stringify(editor)}).dispatchEvent(new ClipboardEvent('paste',{
        clipboardData,bubbles:true,cancelable:true,
      }));
    })()`);
    await check(`!!document.querySelector('${editor} img')`);
    // Explicitly send without archiving: this scenario asserts the original
    // thread stays open while its optimistic reply settles.
    if (await evaluate("document.querySelector('.mx-mail-compose-dialog[data-open] button[type=submit]')?.textContent.includes('发送并归档')")) {
      await click('.mx-mail-compose-dialog[data-open] button[aria-label="更多发送选项"]');
      await check("[...document.querySelectorAll('[role=menuitem]')].some(el=>el.textContent.trim()==='发送')");
      await evaluate("[...document.querySelectorAll('[role=menuitem]')].find(el=>el.textContent.trim()==='发送').click()");
    } else {
      await click('.mx-mail-compose-dialog[data-open] button[type=submit]:not(:disabled)');
    }
    await check('window.signatureSends.length===1 && window.replyStatusReads>0');
    const outgoing = await evaluate('window.signatureSends[0]');
    assert.notEqual(outgoing.archiveAfterSend, true);
    assert.equal(outgoing.subject, 'Independent changed Subject');
    assert.equal(outgoing.body.includes('Independent changed Subject'), false, 'The Subject input never becomes body text');
    assert.match(outgoing.body, /<strong>Paste 你好 🎉<\/strong>/);
    assert.match(outgoing.body, /href="https:\/\/example\.test\/proof"/);
    assert.match(outgoing.body, /Unsafe link label/);
    assert.doesNotMatch(outgoing.body, /javascript:|unsafeScript|tracker\.png/);
    if (process.argv.includes('--beforeinput-paste')) {
      assert.match(outgoing.body, /<em>Beforeinput paste<\/em>/);
      assert.doesNotMatch(outgoing.body, /untrustedBeforeinput/);
    }
    assert.equal(outgoing.files.length, 1);
    const cid = outgoing.files[0].content_id;
    assert.ok(cid && outgoing.body.includes('cid:' + cid));
    const sendSize = await evaluate(`(() => {
      const image=new DOMParser().parseFromString(${JSON.stringify(outgoing.body)},'text/html').querySelector('img[src^="cid:"]');
      return [image.width,image.height,image.style.height];
    })()`);
    assert.deepEqual(sendSize, [600, 177, 'auto']);
    assert.equal(outgoing.files[0].content, await evaluate("window.originalReplyScreenshot.split(',')[1]"),
      'Only the email HTML dimensions change; the CID attachment is byte-identical');
    const draftCard = ".mx-thread-card:has([data-workspace-row^='optimistic:'])";
    const formalCard = `.mx-thread-card:has([data-workspace-row="${archivedReplyId}"])`;
    const replyImageIn = (card) => `document.querySelector(${JSON.stringify(card)})?.querySelector('.mx-provider-message')?.shadowRoot
      ?.querySelector(${JSON.stringify(`img[data-mail-inline-ref="${cid}"]`)})`;
    const imageReady = (card) => `${replyImageIn(card)}?.naturalWidth===1762`;
    await check(imageReady(draftCard));
    await check("document.querySelector('.mx-thread-letter h2')?.textContent.includes('Independent changed Subject')");
    assert.equal(await evaluate(`window.cidRequests.includes(${JSON.stringify(cid)})`), false, 'Pending screenshot uses local bytes');
    await evaluate('window.acceptReply=true');
    await check(`document.querySelector(${JSON.stringify(draftCard)})?.textContent.includes('已受理')`);
    assert.equal(await evaluate(`!!document.querySelector(${JSON.stringify(formalCard)})`), false);
    await evaluate('window.archiveReply=true');
    await check(`!document.querySelector(${JSON.stringify(draftCard)}) && ${imageReady(formalCard)}`);
    await check("document.querySelector('.mx-thread-letter h2')?.textContent.includes('Independent changed Subject')");
    await check(`window.cidRequests.includes(${JSON.stringify(cid)})`);
    assert.equal(await evaluate(`!!document.querySelector(${JSON.stringify(formalCard + ' .mail-attachment-gallery')})`), false);
    await check(`(() => { const img = ${replyImageIn(formalCard)}; return Boolean(img && img.getBoundingClientRect().width <= 600); })()`);
    await check(`(() => { const img = ${replyImageIn(formalCard)}; if (!img) return false; img.click(); return true; })()`);
    const zoom = "document.querySelector('[data-image-lightbox][data-open] img')";
    await check(`${zoom}?.naturalWidth===1762 && ${zoom}.src===window.originalReplyScreenshot`);
    await click('[aria-label="关闭大图"]');
    await check(`!${zoom}`);
    await check(`(() => { const img = ${replyImageIn(formalCard)}; if (!img) return false; img.focus(); return document.activeElement?.closest('.mx-provider-message') !== null || img.getRootNode()?.activeElement === img; })()`);
    for (const type of ['keyDown', 'keyUp']) {
      await call('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    }
    await check(`${zoom}?.naturalWidth===1762`);
    await click('[aria-label="关闭大图"]');
    const reads = await evaluate('window.replyStatusReads');
    await wait(1900);
    assert.equal(await evaluate('window.replyStatusReads'), reads, 'Polling stops after the authoritative reply replaces the temporary row');
    assert.equal(await evaluate('window.signatureSends.length'), 1, 'Reconciliation must not resend');
    console.log('Reply: byte-identical CID at 600px, pending screenshot, automatic replacement and full-resolution pointer/keyboard lightbox.');
    break regression;
  }

  if (threadHeaderAudit) {
    await openLetter();
    const header = '.mx-thread-card[data-open] .mx-thread-header';
    const toggle = header + ' .mx-thread-meta-toggle';
    const detailDate = '.mx-thread-card[data-open] .mx-thread-meta:not([hidden]) time';
    const exp = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')';
    await check(`!!${exp('[data-mail-tracking=opened]')}`);
    assert.equal(await evaluate(`${exp('[data-mail-tracking=opened]')}.getAttribute('aria-label')`), '已打开');
    await check(`/今天.*\\d+:\\d+/.test(${exp(header + ' .mx-thread-date time')}.textContent)`);
    const spacing = await evaluate(`(() => {
      const meta = ${exp(header + ' .mx-thread-header-meta')};
      const extras = meta.querySelector('.mx-thread-header-extras');
      const prior = [...extras.childNodes];
      const translation = document.createElement('span');
      translation.className = 'mx-translate-control';
      translation.innerHTML = '<button class="mx-thread-action"></button><span class="mx-translate-dots" data-active="false"></span>';
      const tracking = meta.querySelector('[data-mail-tracking=opened]');
      extras.replaceChildren(translation);
      const date = meta.querySelector('time');
      const x1 = tracking.getBoundingClientRect().left - translation.lastElementChild.getBoundingClientRect().right;
      const x2 = date.getBoundingClientRect().left - tracking.getBoundingClientRect().right;
      extras.replaceChildren(...prior);
      return {x1, x2};
    })()`);
    assert.ok(spacing.x1 > 0 && spacing.x1 <= 10 && Math.abs(spacing.x1 - spacing.x2) < 1, JSON.stringify(spacing));
    const trigger = '.mx-thread-card .mx-thread-trigger';
    const panel = '.mx-thread-card > div > [data-slot=collapsible-content]';
    await check(`${exp(panel)}.getAnimations().length === 0`);
    const headerHeight = await evaluate(`${exp(header)}.offsetHeight`);
    const senderLeft = await evaluate(`${exp(header + ' .mx-thread-sender')}.getBoundingClientRect().left`);
    await click(trigger);
    await check(`${exp(trigger)}.getAttribute('aria-expanded') === 'false' && ${exp(panel)}.getAnimations().length === 0`);
    assert.equal(await evaluate(`document.querySelector('.mx-thread-date time').textContent`), '今天');
    assert.deepEqual(await evaluate(`(() => {
      const h = document.querySelector('.mx-thread-header');
      const get = (s) => h.querySelector(s).getBoundingClientRect();
      const snippet = get('.mx-thread-snippet');
      const tracking = get('[data-mail-tracking=opened]');
      return [snippet.left - get('.mx-thread-sender').right, tracking.left - snippet.right, tracking.width > 0];
    })()`), [12, 12, true], 'Collapsed preview breathes evenly and retains tracking');
    await click(trigger);
    await check(`!!${exp(header)}`);
    assert.deepEqual(await evaluate(`(() => {
      const h = ${exp(header)};
      return [h.offsetHeight, h.querySelector('.mx-thread-sender').getBoundingClientRect().left, h.getAnimations({subtree:true}).length];
    })()`), [headerHeight, senderLeft, 0], 'Header commits final geometry while the body panel opens');
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
    await evaluate('document.activeElement.blur()');
    assert.equal(await evaluate(`getComputedStyle(${exp(toggle)}).opacity`), '0', 'Desktop hides inactive details caret');
    const size = await evaluate(`${exp(toggle)}.getBoundingClientRect().width`);
    const point = await evaluate(`(() => {
      const r = ${exp(toggle)}.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await check(`getComputedStyle(${exp(toggle)}).opacity === '1'`);
    assert.equal(await evaluate(`${exp(toggle)}.getBoundingClientRect().width`), size, 'Hover must not reflow header');
    for (const type of ['mousePressed', 'mouseReleased']) {
      await call('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
    }
    await check(`!!${exp(detailDate)}`);
    assert.match(await evaluate(`${exp(detailDate)}.textContent`), /\(UTC[+-]\d{2}:\d{2}\)/);
    assert.equal(await evaluate(`${exp(detailDate)}.hasAttribute('tabindex')`), false, 'Full date needs no tooltip');
    await click(toggle);
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
    await evaluate(`${exp(trigger)}.focus()`);
    for (const type of ['keyDown', 'keyUp']) {
      await call('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    }
    await check(`document.activeElement === ${exp(toggle)}`);
    await check(`getComputedStyle(${exp(toggle)}).opacity === '1'`);
    await evaluate('document.activeElement.blur()');
    await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    await call('Emulation.setDeviceMetricsOverride', { width: 420, height: 800, deviceScaleFactor: 1, mobile: false });
    await check("innerWidth === 420 && matchMedia('(hover: none)').matches");
    await check(`getComputedStyle(${exp(toggle)}).opacity === '1'`);
    await click(toggle);
    await check(`!!${exp(detailDate)} && ${exp(header)}.scrollWidth <= ${exp(header)}.clientWidth`);
    await click(trigger);
    await check("document.querySelector('.mx-thread-date time')?.textContent==='今天'");
    assert.ok(await evaluate("document.querySelector('[data-mail-tracking=opened]').getBoundingClientRect().width > 0"));
    console.log('Thread header: stable hover width, focus and touch caret, and full date without tooltip.');
    break regression;
  }

  if (process.argv.includes('--thread-motion-only')) {
    await openPath('/app/mail');
    await click('.mx-row');
    await check("!!document.querySelector('.mx-thread-trigger')");
    const trigger = "document.querySelector('.mx-thread-trigger')";
    const panel = "document.querySelector('.mx-thread-card [data-slot=collapsible-content]')";
    const cardHeight = "document.querySelector('.mx-thread-card').getBoundingClientRect().height";
    await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await evaluate(`(() => {
      window.panelTransitions = [];
      for (const event of ['transitionrun', 'transitionend', 'transitioncancel']) {
        document.addEventListener(event, ({ target, propertyName, elapsedTime, type }) => {
          if (propertyName === 'height' && target === ${panel}) {
            window.panelTransitions.push({ type, elapsedTime });
          }
        });
      }
    })()`);
    const closedHeight = await evaluate(cardHeight);
    await check('typeof window.releaseMessageBody === "function"');
    await check(`${trigger}.getAttribute('aria-busy') === 'true'`);
    await wait(320);
    assert.equal(await evaluate(`${trigger}.getAttribute('aria-expanded')`), 'false');
    assert.equal(await evaluate('window.panelTransitions.length'), 0, 'Cold loading does not start a short expansion');
    assert.ok(Math.abs(await evaluate(cardHeight) - closedHeight) <= 1, 'Collapsed shell holds its height while waiting');

    await evaluate('window.releaseMessageBody()');
    await check(`${trigger}.getAttribute('aria-expanded') === 'true'`);
    await check(select('img[alt=Logo]') + '?.naturalWidth===1');
    await check("window.panelTransitions.some(event => event.type === 'transitionend')");
    const stableHeight = await evaluate(cardHeight);
    assert.ok(stableHeight - closedHeight > 900, 'Opening makes the full long body available');
    const motion = await evaluate('window.panelTransitions');
    assert.deepEqual(motion.map(event => event.type), ['transitionrun', 'transitionend'], 'Only one opening motion');
    assert.ok(Math.abs(motion[1].elapsedTime - 0.24) < 0.001, 'Open uses the height transition token');
    await wait(250);
    assert.ok(Math.abs(await evaluate(cardHeight) - stableHeight) <= 1, 'No secondary height jump');

    await click('.mx-thread-trigger');
    await check("window.panelTransitions.filter(event => event.type === 'transitionend').length === 2");
    await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await call('Emulation.setDeviceMetricsOverride', { width: 420, height: 800, deviceScaleFactor: 1, mobile: false });
    await check(`innerWidth === 420 && ${trigger}.getAttribute('aria-expanded') === 'false'`);
    await evaluate(`${trigger}.focus()`);
    await check("document.activeElement.matches('.mx-thread-trigger')");
    for (const type of ['keyDown', 'keyUp']) {
      await call('Input.dispatchKeyEvent', {
        type, key: ' ', code: 'Space', windowsVirtualKeyCode: 32,
        ...(type === 'keyDown' ? { text: ' ' } : {}),
      });
    }
    await check(`${trigger}.getAttribute('aria-expanded') === 'true'`);
    await check(select('img[alt=Logo]') + '?.naturalWidth===1');
    await wait(280);
    assert.equal(await evaluate('window.panelTransitions.length'), 4, 'Reduced motion does not animate');
    assert.equal(await evaluate('window.mailBodyReads'), 1, 'Reopening uses the same cached body');
    console.log('Thread disclosure: stable cold load, one full 240ms height transition, cache reuse, and keyboard/reduced motion at 420px.');
    break regression;
  }

  if (process.argv.includes('--thread-cancel-only')) {
    await openPath('/app/mail');
    await click('.mx-row');
    await check('typeof window.releaseMessageBody === "function"');
    await click('button[aria-label="返回列表"]');
    await check("!!document.querySelector('.mx-row') && window.mailBodyWasAborted");
    await evaluate('window.releaseMessageBody()');
    assert.equal(await evaluate("document.querySelectorAll('.mx-thread-reader').length"), 0);
    await click('.mx-row');
    await check(select('img[alt=Logo]') + '?.naturalWidth===1');
    assert.equal(await evaluate('window.mailBodyReads'), 2, 'Canceled results must not populate the active reader');
    for (let index = 0; index < 4; index++) {
      await click('.mx-thread-trigger');
      await wait(35);
    }
    await wait(280);
    assert.equal(await evaluate("document.querySelector('.mx-thread-trigger').getAttribute('aria-expanded')"), 'true');
    assert.equal(await evaluate("document.querySelector('.mx-thread-card').getAnimations().length"), 0, 'Rapid reversals leave no fixed height');
    console.log('Thread cancellation: leaving aborts cold body; reopen and rapid reversals are safe.');
    break regression;
  }

  if (process.argv.some(arg => ['--compose-staged-18mb','--compose-staged-preparation','--compose-staged-sender','--compose-staged-legacy','--compose-staged-resource-404','--compose-staged-discard-recovery'].includes(arg))) {
    const testPreparation = process.argv.includes('--compose-staged-preparation');
    const testSender = process.argv.includes('--compose-staged-sender');
    const testLegacy = process.argv.includes('--compose-staged-legacy');
    const testResource404 = process.argv.includes('--compose-staged-resource-404');
    const test404 = testLegacy || testResource404;
    const testDiscard = process.argv.includes('--compose-staged-discard-recovery');
    await openPath('/app/mail');
    await click('.mx-write');
    const modal = '.mx-mail-compose-dialog[data-open]';
    // Composer fields can be mounted before its lazy rich-text editor.
    // Wait for the actual interactive editor, not just the modal/subject.
    await check(`!!document.querySelector('${modal} input[placeholder=主题]') && !!document.querySelector('${modal} [contenteditable=true]')`);
    await evaluate(`(() => {
      window.__stagedUploads = [];
      const NativeXHR = window.XMLHttpRequest;
      window.XMLHttpRequest = function MockXHR() {
        const xhr = {
          upload: {},
          status: 200,
          responseText: '',
          open(method, url) { this._method = method; this._url = new URL(url); },
          setRequestHeader() {},
          getResponseHeader(name) { return String(name || '').toLowerCase() === 'content-type' ? 'application/json' : null; },
          abort() { this._aborted = true; },
          send(blob) {
            if (this._url.pathname.endsWith('/drafts/attachments')) {
              const idx = window.__stagedUploads.length + 1;
              const byteSize = blob?.size ?? 0;
              const filename = this._url.searchParams.get('filename') || 'file.bin';
              const clientUploadKey = this._url.searchParams.get('clientUploadKey') || '';
              const contentId = this._url.searchParams.get('contentId');
              window.__stagedUploads.push({ filename, byteSize, clientUploadKey, contentId, account:this._url.searchParams.get('account') });
              setTimeout(() => {
                if (this._aborted) return;
                this.upload.onprogress?.({ lengthComputable: true, loaded: byteSize, total: byteSize });
                if (${test404}) {
                  this.status = 404;
                  this.responseText = JSON.stringify({error:${JSON.stringify(testLegacy ? 'not_found' : 'provider_not_found')}});
                  this.onload?.();
                  return;
                }
                if (contentId && window.__failNextCid) {
                  window.__failNextCid = false;
                  this.status = 503;
                  this.responseText = JSON.stringify({error:'storage_error'});
                  this.onload?.();
                  return;
                }
                this.responseText = JSON.stringify({
                  id: '70000000-0000-4000-8000-' + String(idx).padStart(12, '0'),
                  filename,
                  contentType: 'application/octet-stream',
                  contentId,
                  byteSize,
                  sha256: String(idx).repeat(64).slice(0, 64),
                  authGeneration: 1,
                });
                this.onload?.();
              }, 10);
              return;
            }
            const real = new NativeXHR();
            return real.send(blob);
          },
        };
        return xhr;
      };
    })()`);
    await evaluate(`(() => {
      const m = document.querySelector('${modal}');
      const setVal = (el, v) => {
        const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
        d.set.call(el, v);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      const toInput = m.querySelector('input[aria-label="收件人"]');
      setVal(toInput, 'to@example.test');
      toInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      setVal(m.querySelector('input[placeholder=主题]'), '18MB staged E2E');
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(${test404 || testDiscard ? 1234 : 10_000_000})], 'part-10mb.bin', { type: 'application/octet-stream' }));
      if (!${testPreparation || testSender || test404 || testDiscard}) dt.items.add(new File([new Uint8Array(8_000_000)], 'part-8mb.bin', { type: 'application/octet-stream' }));
      const fileInput = m.querySelector('input[type="file"]');
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    if (test404) {
      await check('window.__stagedUploads.length === 1');
      await check(`!document.querySelector('${modal}')?.textContent.includes('正在上传')`);
      const editor = `${modal} [contenteditable=true]`;
      await check(`!!document.querySelector('${editor}')`);
      await evaluate(`document.querySelector('${editor}').focus()`);
      await call('Input.insertText', { text: 'legacy 404 test' });
      if (testLegacy) {
        await click(`${modal} button[type=submit]:not(:disabled)`);
        await check('window.signatureSends.length === 1');
        const outgoing = await evaluate('window.signatureSends[0]');
        assert.equal(outgoing.files.length, 1);
        assert.equal(Buffer.from(outgoing.files[0].content, 'base64').length, 1234);
        assert.ok(!outgoing.stagedAttachments?.length);
      } else {
        assert.equal(await evaluate('window.signatureSends.length'), 0);
        assert.ok(await evaluate(`!!document.querySelector('${modal} button[type=submit]:disabled')`));
      }
      console.log('Verified staging 404: only exact legacy route fallback permits original bytes; provider 404 blocks send.');
      break regression;
    }
    if (testDiscard) {
      await check('window.__stagedUploads.length === 1');
      await check(`!document.querySelector('${modal}')?.textContent.includes('正在上传')`);
      await evaluate("sessionStorage.setItem('offline-discard','yes')");
      await click(`${modal} button[aria-label="删除草稿"]`);
      await check(`!document.querySelector('${modal}')`);
      await check('window.__wholeDraftDiscards?.length === 1');
      const expected = await evaluate('window.__wholeDraftDiscards[0]');
      assert.ok(expected.draft, 'Discard is scoped to the precise draft');
      const outbox = `new Promise((resolve,reject)=>{const r=indexedDB.open('getrich-mail-drafts',4);r.onerror=()=>reject(r.error);r.onsuccess=()=>{const db=r.result;const q=db.transaction('attachment-cleanup').objectStore('attachment-cleanup').getAll();q.onsuccess=()=>{db.close();resolve(q.result)};q.onerror=()=>reject(q.error)}})`;
      const pending = await evaluate(outbox);
      assert.ok(pending.some(row=>row.draft === expected.draft && row.uploadKey == null));
      await evaluate("sessionStorage.removeItem('offline-discard')");
      await openPath('/app/mail');
      await check('window.__wholeDraftDiscards?.length === 1');
      assert.deepEqual(await evaluate('window.__wholeDraftDiscards[0]'), expected);
      await check(`(async()=>!(await (${outbox})).some(row=>row.draft===${JSON.stringify(expected.draft)}))()`);
      console.log('Verified whole-draft discard remains durable after HTTP failure and is replayed on reload.');
      break regression;
    }
    if (testSender) {
      await check('window.__stagedUploads.length === 1');
      await check(`!document.querySelector('${modal}')?.textContent.includes('正在上传')`);
      await click(`${modal} button[aria-label^="发件人："]`);
      await check("[...document.querySelectorAll('[aria-label=选择发件人] [role=menuitemradio]')].some(el=>el.textContent.includes('second@example.test'))");
      await evaluate("[...document.querySelectorAll('[aria-label=选择发件人] [role=menuitemradio]')].find(el=>el.textContent.includes('second@example.test')).click()");
      await check('window.__stagedUploads.length === 2 && window.__revokedUploadKeys?.length === 1');
      await check(`!document.querySelector('${modal}')?.textContent.includes('正在上传')`);
      const uploads = await evaluate('window.__stagedUploads');
      const removals = await evaluate('window.__revokedUploadKeys');
      assert.equal(uploads[0].account, 'a'.repeat(64));
      assert.equal(uploads[1].account, 'b'.repeat(64));
      assert.notEqual(uploads[1].clientUploadKey, uploads[0].clientUploadKey);
      assert.deepEqual(removals[0], {account:uploads[0].account,key:uploads[0].clientUploadKey});
      assert.equal(uploads[1].byteSize, uploads[0].byteSize);
      assert.equal(await evaluate('window.signatureSends.length'), 0);
      console.log('Verified actual composer sender switch revokes old upload and stages identical bytes under new mailbox.');
      break regression;
    }
    if (testPreparation) {
      await check('window.__stagedUploads.length === 1');
      const editor = `${modal} [contenteditable=true]`;
      await check(`!!document.querySelector('${editor}')`);
      await evaluate(`document.querySelector('${editor}').focus()`);
      await call('Input.insertText', { text: 'CID preparation test' });
      const pasteFormat = process.argv.includes('--paste-tiff') ? 'tiff' :
        process.argv.includes('--paste-generic-png') ? 'generic' : 'png';
      let tiffBase64 = '';
      if (pasteFormat === 'tiff') {
        const { default: UTIF } = await import('utif');
        const rgba = new Uint8Array(360 * 120 * 4);
        for (let i = 0; i < rgba.length; i += 4) rgba.set([31, 75, 84, 255], i);
        tiffBase64 = Buffer.from(UTIF.encodeImage(rgba.buffer, 360, 120)).toString('base64');
      }
      if (pasteFormat !== 'png') {
        await evaluate(`(() => {
          const clipboardData = new DataTransfer();
          clipboardData.items.add(new File(['<svg onload="throw 1">'], 'disguised.png', {type:'image/png'}));
          document.querySelector('${editor}').dispatchEvent(new ClipboardEvent('paste', {clipboardData,bubbles:true,cancelable:true}));
        })()`);
        await check(`document.querySelector('${modal} .mx-compose-paste-status')?.textContent.includes('请粘贴')`);
        assert.equal(await evaluate(`document.querySelectorAll('${editor} img').length`), 0);
      }
      await evaluate(`(() => {
        const clipboardData = new DataTransfer();
        const canvas = document.createElement('canvas');
        canvas.width = 360; canvas.height = 120;
        const paint = canvas.getContext('2d');
        paint.fillStyle = '#1f4b54'; paint.fillRect(0,0,360,120);
        window.__originalPastePng = canvas.toDataURL('image/png');
        const png = window.__originalPastePng.split(',')[1];
        const format = ${JSON.stringify(pasteFormat)};
        const payload = format === 'tiff' ? ${JSON.stringify(tiffBase64)} : png;
        const type = format === 'tiff' ? 'image/tiff' : format === 'generic' ? 'application/octet-stream' : 'image/png';
        clipboardData.items.add(new File([Uint8Array.from(atob(payload), c => c.charCodeAt(0))], format === 'tiff' ? 'screenshot.tiff' : 'screenshot.png', {type}));
        document.querySelector('${editor}').dispatchEvent(new ClipboardEvent('paste', {clipboardData,bubbles:true,cancelable:true}));
        window.__failNextCid = true;
      })()`);
      await check(`document.querySelector('${editor} img')?.naturalWidth===360 && document.querySelector('${editor} img')?.naturalHeight===120`);
      if (pasteFormat !== 'tiff') {
        assert.equal(await evaluate(`document.querySelector('${editor} img').src`), await evaluate('window.__originalPastePng'), 'Clipboard PNG bytes are unchanged');
      } else {
        assert.deepEqual(await evaluate(`(() => {
          const image=document.querySelector('${editor} img');
          const canvas=document.createElement('canvas'); canvas.width=360; canvas.height=120;
          const ctx=canvas.getContext('2d'); ctx.drawImage(image,0,0);
          return Array.from(ctx.getImageData(180,60,1,1).data);
        })()`), [31,75,84,255], 'TIFF clipboard conversion keeps the original pixel values');
      }
      await click(`${modal} button[type=submit]:not(:disabled)`);
      await check('window.__preparationCalls?.length === 2 && !window.__failNextCid');
      await check(`!!document.querySelector('${modal} button[type=submit]:not(:disabled)')`);
      const firstCalls = await evaluate('window.__preparationCalls');
      assert.equal(firstCalls[0].finish, false);
      assert.deepEqual(firstCalls[1], {...firstCalls[0], finish:true});
      assert.equal(await evaluate('window.signatureSends.length'), 0);
      await click(`${modal} button[type=submit]:not(:disabled)`);
      await check('window.signatureSends.length === 1');
      const calls = await evaluate('window.__preparationCalls');
      const uploads = await evaluate('window.__stagedUploads');
      const outgoing = await evaluate('window.signatureSends[0]');
      assert.notEqual(calls[2].key, calls[0].key);
      assert.equal(calls[2].finish, false);
      assert.equal(uploads.length, 3, 'Selected file stays staged across retry');
      assert.ok(uploads[1].clientUploadKey.startsWith('prep:' + calls[0].key + ':'));
      assert.ok(uploads[2].clientUploadKey.startsWith('prep:' + calls[2].key + ':'));
      assert.ok(outgoing.body.includes('cid:' + uploads[2].contentId));
      assert.equal(outgoing.files.length, 0);
      assert.equal(outgoing.stagedAttachments.length, 2, 'Only selected file and current CID are sent');
      assert.equal(outgoing.stagedAttachments[0].byteSize, 10_000_000);
      assert.equal(outgoing.stagedAttachments[1].byteSize, uploads[2].byteSize);
      console.log('Verified compose actual CID upload failure cleanup, preparation retry, retained regular attachment and exact payload, paste format: ' + pasteFormat);
      break regression;
    }
    await check(`window.__stagedUploads.length === 2`);
    await check(`document.querySelector('${modal}').textContent.includes('18.00 MB')`);
    // Verify +1 byte (18,000,001 total) is rejected by the compose UI.
    await evaluate(`(() => {
      const m = document.querySelector('${modal}');
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(1)], 'plus-one.bin', { type: 'application/octet-stream' }));
      const fileInput = m.querySelector('input[type="file"]');
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await check(`document.querySelector('${modal}').textContent.includes('18 MB')`);
    assert.equal(await evaluate(`window.__stagedUploads.length`), 2);
    // Submit send and verify payload carries small stagedAttachments refs instead of 18MB Base64 JSON.
    await evaluate(`(() => {
      const m = document.querySelector('${modal}');
      const ed = m.querySelector('[contenteditable="true"]');
      ed.textContent = 'Hello 18MB staged';
      ed.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await click(`${modal} button[type=submit]:not(:disabled)`);
    await check(`window.signatureSends.length === 1`);
    const sentPayload = await evaluate(`window.signatureSends[0]`);
    assert.equal(sentPayload.files.length, 0);
    assert.equal(sentPayload.stagedAttachments.length, 2);
    assert.equal(
      sentPayload.stagedAttachments.reduce((s, a) => s + a.byteSize, 0),
      18_000_000,
    );
    assert.ok(JSON.stringify(sentPayload).length < 4096);
    console.log('Verified real 18,000,000-byte compose UI staging, +1 rejection, and small send ref payload.');
    break regression;
  }

  if (process.argv.includes('--attachment-runtime-only')) {
    await openPath('/app/mail');
    await check(
      'document.readyState==="complete" && Boolean(document.querySelector("#root > *")) && location.origin===' +
        JSON.stringify(origin.origin),
    );
    const { default: utif } = await import('utif');
    const tiff = Buffer.from(utif.encodeImage(new Uint8Array([0, 0, 0, 255]).buffer, 1, 1)).toString('base64');
    const sample = Buffer.from('%PDF-1.7\n').toString('base64');
    const result = await evaluate(`(async () => {
      const { loadMailAttachmentImage, loadMailAttachmentPreview, mailAttachmentPreview } =
        await import('/src/features/mail/mail-attachment-preview.ts');
      const tiff = new Blob([Uint8Array.from(atob(${JSON.stringify(tiff)}), c => c.charCodeAt(0))]);
      const signal = new AbortController().signal;
      const limits = [];
      const readTiff = async (_id, _signal, maxBytes) => { limits.push(maxBytes); return tiff; };
      const rule = mailAttachmentPreview({id:'tiff', filename:'art.tiff', byteSize:tiff.size});
      const decoded = await loadMailAttachmentPreview(readTiff, 'tiff', rule.kind, rule.mime, signal, rule.thumbnailBytes);
      const enlarged = await loadMailAttachmentImage(readTiff, 'tiff', rule.kind, rule.mime, signal, decoded.blob);
      const artboard = await loadMailAttachmentPreview(
        async () => new Blob([atob(${JSON.stringify(sample)})]), 'art', 'ai', '', signal,
      );
      const { readMailAttachmentWithVariant, readMailPdfPreview } = await import('/src/services/integrations/mail.ts');
      const previewCanvas = new OffscreenCanvas(32,16);
      const previewContext = previewCanvas.getContext('2d');
      previewContext.fillRect(0,0,32,16);
      const previewBytes = new Uint8Array(await (await previewCanvas.convertToBlob({type:'image/webp'})).arrayBuffer());
      const active = location.origin;
      const routed = [];
      const commands = [];
      let mode = 'raw';
      window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
        if (command === 'desktop_http_binary_request') {
          commands.push(command);
          if (mode === 'legacy') throw Error('Command desktop_http_binary_request not found');
          if (mode === 'not-found') throw Error('attachment not found');
          if (mode === 'damaged') return new ArrayBuffer(2);
          routed.push(args);
          const headers = mode === 'thumbnail' ? {
            'Content-Type':'image/webp','x-getrich-mail-variant':'thumbnail',
          } : {'Content-Type':'application/pdf'};
          const status = mode === 'bad-status' ? '500' : mode === 'unsupported-thumbnail' ? 415 : 200;
          const meta = new TextEncoder().encode(JSON.stringify({status, headers}));
          const bytes = mode === 'thumbnail' ? previewBytes
            : Uint8Array.from(atob(${JSON.stringify(sample)}), c=>c.charCodeAt(0));
          const frame = new Uint8Array(4+meta.length+bytes.length);
          new DataView(frame.buffer).setUint32(0,meta.length,false);
          frame.set(meta,4); frame.set(bytes,4+meta.length); return frame.buffer;
        }
        const requestPath = String(args?.request?.path ?? '');
        if (command === 'desktop_http_request' && !requestPath.startsWith('/api/mail/attachment')) {
          return { status: 204, bodyBase64: '', headers: {} };
        }
        commands.push(command);
        if (command !== 'desktop_http_request' || mode !== 'legacy') throw Error('Unexpected test IPC: ' + command);
        routed.push(args);
        return { status: 200, bodyBase64: ${JSON.stringify(sample)}, headers: {'Content-Type':'application/pdf'} };
      }};
      localStorage.setItem('getrich.desktop.activeServer', active);
      const pdf = await readMailPdfPreview(${JSON.stringify(accountId)},${JSON.stringify(threadId)},${JSON.stringify(messageId)},${JSON.stringify(attachmentId)},new AbortController().signal);
      const rawCommands = [...commands];
      const { desktopPlatform } = await import('/src/lib/platform/index.ts');
      mode='legacy';
      const legacy = await desktopPlatform.httpBinaryRequest(active,{method:'GET',path:'/api/mail/attachment'});
      const invalidResults=[];
      for (mode of ['not-found','damaged','bad-status']) {
        const before = commands.length;
        let failed=false;
        try { await desktopPlatform.httpBinaryRequest(active,{method:'GET',path:'/api/mail/attachment'}); } catch { failed=true; }
        invalidResults.push({mode,failed,commands:commands.slice(before)});
      }
      const requestThumbnail = () => readMailAttachmentWithVariant(
        ${JSON.stringify(accountId)},${JSON.stringify(threadId)},${JSON.stringify(messageId)},
        ${JSON.stringify(attachmentId)},signal,4,'thumb',true,
      );
      const beforeThumbs = commands.length;
      mode = 'thumbnail';
      const {blob: derived, originalFallback} = await requestThumbnail();
      const thumbnailResults = [];
      for (mode of ['raw','unsupported-thumbnail']) {
        const before = commands.length;
        let failed = false;
        try { await requestThumbnail(); } catch { failed = true; }
        thumbnailResults.push({mode,failed,commands:commands.slice(before)});
      }
      localStorage.removeItem('getrich.desktop.activeServer');
      return {decoded:decoded.kind, imageType:enlarged.type, limits, tiffBytes:tiff.size,
        artboard:artboard.kind, mime:pdf.type, signature:await pdf.text(), routed,
        rawCommands, legacySignature:new TextDecoder().decode(legacy.bodyBytes), invalidResults,
        derivedType:derived.type, originalFallback, thumbnailResults, thumbCommands:commands.slice(beforeThumbs)};
    })()`);
    assert.equal(result.decoded, 'image');
    assert.equal(result.imageType, 'image/png');
    assert.deepEqual(result.limits, [result.tiffBytes], 'Opening a prepared TIFF does not fetch it twice');
    assert.equal(result.artboard, 'pdf-blob', 'AI PDF artboards are not passed to the image-only lightbox');
    assert.equal(result.mime, 'application/pdf');
    assert.ok(result.signature.startsWith('%PDF-'));
    assert.equal(result.routed.length, 6);
    assert.deepEqual(result.rawCommands, ['desktop_http_binary_request']);
    assert.ok(result.legacySignature.startsWith('%PDF-'));
    assert.ok(result.invalidResults.every(item=>item.failed && item.commands.join(',')==='desktop_http_binary_request'));
    assert.equal(result.derivedType, 'image/webp');
    assert.equal(result.originalFallback, false);
    assert.deepEqual(result.thumbCommands, Array(3).fill('desktop_http_binary_request'));
    assert.ok(result.thumbnailResults.every(item=>item.failed && item.commands.join(',')==='desktop_http_binary_request'));
    assert.ok(result.routed.slice(-3).every(({request}) => new URL(request.path, origin).searchParams.get('preview') === 'thumb'));
    const url = new URL(result.routed[0].request.path, origin);
    assert.equal(url.pathname, '/api/mail/attachment');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      account: accountId, thread: threadId, message: messageId, attachment: attachmentId, preview: 'pdf',
    });
    console.log('Bounded TIFF worker and desktop PDF and derived thumbnail IPC with no original fallback verified in Chromium.');
    break regression;
  }
  if (process.argv.includes('--reader-image-policy')) {
    const notice = "document.querySelector('.mx-thread-content').textContent";
    const set = (pairs) => evaluate(`Object.entries(${JSON.stringify(pairs)}).forEach(([key,value]) => sessionStorage.setItem(key,value))`);
    await openLetter();
    await check(select('img[alt=inline-extra-6]') + '?.naturalWidth===1');
    await check(`${notice}.includes('已阻止加载外链图片')`);
    assert.equal(await evaluate('!!' + select('img[alt=hero]')), false);
    await evaluate("Array.from(document.querySelectorAll('.mx-thread-content button')).find(b=>b.textContent.trim()==='显示图片').click()");
    await check(select('img[alt=hero]') + '?.referrerPolicy==="no-referrer"');
    await check(`${select('[data-mail-image-unavailable]')}?.textContent.includes('hero')`);
    assert.equal(await evaluate(`${notice}.includes('已阻止加载外链图片')`), false);
    assert.equal(await evaluate(`${notice}.includes('已拦截')`), false);

    await set({'reader-from-self':'yes'});
    await openLetter();
    await check(`${notice}.includes('已阻止加载外链图片')`);
    assert.equal(await evaluate('!!' + select('img[alt=hero]')), false, 'From is not proof of a sent copy');

    await set({'reader-sent':'yes','reader-images':'never'});
    await openLetter();
    await check(select('img[alt=Logo]') + '?.naturalWidth===1');
    assert.equal(await evaluate('!!' + select('img[alt=hero]')), false, 'Never applies to sent copies');
    assert.equal(await evaluate("window.cidRequests.includes('quoted@fixture.test')"), false);
    await click('button[aria-label="显示引用文本"]');
    await check("document.querySelector('.mx-mail-quote .mx-provider-message')?.shadowRoot?.querySelector('img[alt=inline-history]')?.naturalWidth===1");
    assert.equal(await evaluate("!!document.querySelector('.mx-mail-quote .mx-provider-message')?.shadowRoot?.querySelector('img[alt=history-fixture]')"), false);
    assert.equal(await evaluate(`${notice}.includes('已阻止加载外链图片') || ${notice}.includes('已拦截')`), false);
    assert.equal(await evaluate('!!' + select('img[alt=own-pixel]')), false, 'Sent copy must never request its own tracking URL');

    await set({'reader-sent':'no','reader-from-self':'','reader-images':'never'});
    await openLetter();
    assert.equal(await evaluate('!!' + select('img[alt=hero]')), false);
    assert.equal(await evaluate(`${notice}.includes('显示图片')`), false);

    await set({'reader-images':'on','reader-cid-fail':'1'});
    await openPath('/app/mail');
    await click('.mx-row');
    await check("document.querySelector('.mx-thread-trigger')?.getAttribute('aria-expanded')==='true'");
    await check(select('img[alt=hero]') + '?.referrerPolicy==="no-referrer"');
    await check(`${select('body')}?.textContent.includes('图片加载失败（Logo）')`);
    assert.equal(await evaluate("!!document.querySelector('.mx-mail-quote .mx-provider-message')"), false, 'Quote is not inserted before disclosure');
    await click('button[aria-label="显示引用文本"]');
    await check("document.querySelector('.mx-mail-quote .mx-provider-message')?.shadowRoot?.querySelector('img[alt=history-fixture]')?.referrerPolicy === 'no-referrer'");
    assert.equal(await evaluate(`${notice}.includes('已阻止加载外链图片') || ${notice}.includes('已拦截')`), false);
    // Once the same message has exhausted transient retries, reconnecting
    // should recover its CID without closing/reopening or reloading the page.
    await evaluate("sessionStorage.removeItem('reader-cid-fail'); window.dispatchEvent(new Event('online'));");
    await check(select('img[alt=Logo]') + '?.naturalWidth===1');
    console.log('Reader image policy: manual consent, actual failure, CID recovery in-place, sent copy, no own pixel, spoofed From and always/never.');
    break regression;
  }

  if (process.argv.includes('--thread-surface-only')) {
    await openPath('/app/mail');
    await click('.mx-row');
    const header = "document.querySelector('.mx-thread-header')";
    await check("!!document.querySelector('.mx-thread-card[data-open] .mx-thread-header')");
    for (const dark of [false, true]) {
      await evaluate(`document.documentElement.classList.toggle('dark', ${dark})`);
      await check(`(() => {
        const sample = document.createElement('div');
        sample.style.backgroundColor = 'var(--color-fill-soft)';
        document.body.append(sample);
        const title = getComputedStyle(${header});
        const matches = title.backgroundImage === 'none' &&
          title.backgroundColor === getComputedStyle(sample).backgroundColor;
        sample.remove();
        return matches;
      })()`);
    }
    await click('.mx-thread-trigger');
    await check(`getComputedStyle(${header}).backgroundColor === 'rgba(0, 0, 0, 0)'`);
    console.log('Expanded mail header uses the shared soft fill in both themes; collapsed remains clear.');
    break regression;
  }

  if (exportOnly) {
    await openPath('/app/mail');
    await check('!!document.querySelector(".mx-row")');
    await evaluate(`(() => {
      Object.defineProperty(navigator,'userAgent',{ value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
      localStorage.setItem('getrich.desktop.activeServer',location.origin);
      const saved = new Set();
      window.exports = []; window.originals = []; window.opened = 0;
      window.__TAURI_INTERNALS__ = { invoke: async (cmd, args, options) => {
        if (cmd === 'desktop_mail_export_session') return 'scope:1';
        if (cmd === 'desktop_cache_get' && ['cache','sqlite'].includes(window.exportFault) && args.cacheKey.endsWith('b'.repeat(64))) {
          return JSON.stringify({desktopCacheAt:Date.now(),data:window.exportFault === 'sqlite'
            ? {...window.exportTail,source:'sqlite',nextCursor:'sqlite-thread:1700000000:m'} : window.exportTail});
        }
        if (cmd === 'desktop_mail_thread_local' && args.cursor === 'sqlite-thread:1700000000:m') {
          window.localExportPage = true;
          return {messages:[],nextCursor:null,source:'sqlite'};
        }
        if (cmd === 'desktop_export_mail_attachment') {
          if (args.session !== 'scope:1') throw Error('wrong session');
          if (args.openFolder) { window.opened++; return true; }
          window.exports.push(args.target);
          if (window.exportFault === 'limit' && args.target.assetId==='asset-reply') throw '会话文件夹容量不足。';
          if (window.exportFault === 'writeLimit') return false;
          return saved.has(args.target.assetId);
        }
        if (cmd === 'desktop_write_attachment_cache') {
          if (window.exportFault === 'writeLimit') throw '附件缓存容量不足。';
          const h = options.headers;
          if (h['x-getrich-variant'] !== 'original' || h['x-getrich-export-session'] !== 'scope:1' ||
              new TextDecoder().decode(args) !== 'test') throw Error('invalid original');
          saved.add(h['x-getrich-asset-id']); return true;
        }
        if (cmd === 'desktop_http_binary_request') {
          const url = new URL(args.request.path,location.origin);
          if (url.searchParams.has('preview')) throw Error('no thumbnail');
          window.originals.push(Object.fromEntries(url.searchParams));
          const meta = new TextEncoder().encode(JSON.stringify({status:200,headers:{'content-type':'application/pdf'}}));
          const frame = new Uint8Array(4+meta.length+4);
          new DataView(frame.buffer).setUint32(0,meta.length,false);
          frame.set(meta,4); frame.set(new TextEncoder().encode('test'),4+meta.length); return frame.buffer;
        }
        if (cmd === 'desktop_http_request') {
          const res = await fetch(args.request.path,args.request);
          return {status:res.status,headers:Object.fromEntries(res.headers),body:await res.text()};
        }
        return null;
      }};
    })()`);
    await click('.mx-row');
    const single = '[aria-label="保存到会话文件夹：proof.pdf"]';
    await check('!!document.querySelector(' + JSON.stringify(single) + ')');
    assert.deepEqual(await evaluate('window.originals'), []);
    await click(single);
    await check('window.exports.length===2');
    const action = async (title) => {
      const button = `[...document.querySelectorAll('.mail-attachment-gallery button')].find(b=>b.innerText.trim()==='${title}' && !b.disabled)`;
      await check('!!' + button);
      await evaluate(button + '.click()');
    };
    await action('保存会话附件');
    await check("window.exports.filter(t=>t.assetId==='asset-reply').length===2");
    await action('打开文件夹');
    await check('window.opened===1');
    assert.deepEqual(await evaluate('window.originals.map(o=>o.thread)'), [deliveredThread,threadId]);
    assert.equal(await evaluate(`window.exports.every(t=>t.thread==='${threadId}' && t.mailbox==='${accountId}')`), true);
    const firstDay = await evaluate("new Date(1700000000000).toLocaleDateString('sv-SE')");
    assert.ok((await evaluate('window.exports.map(t=>t.date)')).every(day=>day===firstDay), 'oldest message sets the folder date even for a single file');
    for (const fault of ['sqlite', 'cache', 'missing', 'limit']) {
      await evaluate(`window.exports=[];window.exportFault=${JSON.stringify(fault)}`);
      await action('保存会话附件');
      await check("window.exports.length>0 && document.querySelector('.mail-attachment-gallery [role=alert]')?.textContent.includes('已保存')");
      if (fault === 'limit') {
        await check("document.querySelector('.mail-attachment-gallery [role=alert]').textContent.includes('会话文件夹容量不足')");
      } else {
        assert.deepEqual(await evaluate('window.exports.map(t=>t.date)'), fault === 'missing' ? [''] : ['', ''], fault);
        if (fault === 'sqlite') assert.equal(await evaluate("window.localExportPage"), true);
      }
    }
    await evaluate("window.exports=[];window.exportFault='split'");
    await action('保存会话附件');
    await check("document.querySelector('.mail-attachment-gallery [role=alert]')?.textContent.includes('会话已变更')");
    assert.equal(await evaluate('window.exports.length'), 0, 'mismatched conversation must not mix folders');
    await evaluate("window.exportFault='writeLimit'");
    await click(single);
    await check("document.querySelector('.mail-attachment-gallery [role=alert]')?.textContent.includes('附件缓存容量不足')");
    await call('Emulation.setDeviceMetricsOverride', {width:960,height:640,deviceScaleFactor:1,mobile:false});
    await check(`[...document.querySelectorAll('.mail-attachment-gallery')].some(el=>el.clientWidth>0 && el.scrollWidth<=el.clientWidth)`);
    console.log('Windows mail export actions verified with simulated IPC, original thread identities and pagination.');
    break regression;
  }
  if (process.argv.includes('--attachments-only')) {
    await openLetter();
    await evaluate(`(() => {
      const csp=document.createElement('meta');
      csp.httpEquiv='Content-Security-Policy';
      csp.content="img-src 'self' data: blob: https:";
      document.head.append(csp);
    })()`);
    const lightbox = '[data-image-lightbox][data-open]';
    const preview = '[aria-label="预览图片：design.png"]';
    await check("Array.from(document.querySelectorAll('.mail-attachment-gallery img')).some(img=>img.naturalWidth===1)");
    await check("document.querySelector('.mail-attachment-gallery').textContent.includes('3 个附件 · 179 B')");
    assert.equal(await evaluate("getComputedStyle(document.querySelector('.mail-attachment-gallery [data-slot=attachment-media]')).aspectRatio"), '3 / 2');
    await check("Array.from(document.querySelectorAll('.mail-attachment-gallery img')).map(img=>img.naturalWidth).sort().join(',')==='1,2,32'");
    assert.equal(await evaluate('window.attachmentRequests'), 2, 'only the raster and SVG use originals for automatic previews');
    assert.deepEqual(await evaluate('window.designThumbnailRequests'), [attachmentId]);
    assert.deepEqual((await evaluate('window.attachmentLimits')).map((entry)=>entry[1]).sort(), ['107','68']);
    await click(preview);
    await check(`document.querySelector('${lightbox} img')?.naturalWidth===1`);
    assert.equal(await evaluate('window.attachmentRequests'), 2);
    assert.equal(await evaluate('window.savedAttachment'), undefined);
    assert.equal(await evaluate(`document.querySelector('${lightbox}').contains(document.activeElement)`), false);
    await click('[aria-label="下载原图"]');
    await check("window.savedAttachment==='design.png'");
    assert.equal(await evaluate('window.attachmentRequests'), 2);
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await check("!document.querySelector('[data-image-lightbox]')");
    await click('[aria-label="下载附件：brand.svg"]');
    await check("window.savedAttachment==='brand.svg'");
    assert.equal(await evaluate('window.attachmentRequests'), 3);
    assert.equal(await evaluate("!!document.querySelector('[data-image-lightbox]')"), false);
    const pdf = 'a[aria-label="在新标签页预览 PDF：proof.pdf"]';
    await check(`!!document.querySelector(${JSON.stringify(pdf)})`);
    const link = await evaluate(`(() => {
      const a=document.querySelector(${JSON.stringify(pdf)});
      return {href:a.href,target:a.target,noopener:a.relList.contains('noopener'),noreferrer:a.relList.contains('noreferrer')};
    })()`);
    assert.equal(link.target, '_blank');
    assert.equal(link.noopener && link.noreferrer, true);
    const url = new URL(link.href);
    assert.equal(url.origin, origin.origin);
    assert.equal(url.pathname, '/api/mail/attachment');
    assert.equal(url.searchParams.get('attachment'), attachmentId);
    assert.equal(url.searchParams.get('preview'), 'pdf');
    // Native tab navigation must not be mistaken for a fetch in the reader.
    const readerTarget = (await call('Target.getTargetInfo')).targetInfo.targetId;
    await call('Network.setBlockedURLs', { urls: ['https://*/*'] });
    const point = await evaluate(`(() => {
      const a=document.querySelector(${JSON.stringify(pdf)});
      a.scrollIntoView({block:'center'});
      const {x,y,width,height}=a.getBoundingClientRect();
      return {x:x+width/2,y:y+height/2};
    })()`);
    await call('Input.dispatchMouseEvent', { type:'mousePressed', ...point, button:'left', clickCount:1 });
    await call('Input.dispatchMouseEvent', { type:'mouseReleased', ...point, button:'left', clickCount:1 });
    const devtools = browser.devToolsBase;
    let pdfTab, tabs;
    for (let n = 0; n < 50 && !pdfTab; n++) {
      tabs = await fetch(devtools + '/json/list').then((response) => response.json());
      pdfTab = tabs.find((tab) => tab.type === 'page' && tab.id !== readerTarget && tab.url === link.href);
      if (!pdfTab) await wait(50);
    }
    assert.ok(pdfTab, `opens the PDF URL in a separate browser tab: ${tabs?.map((tab) => tab.url).join(', ')}`);
    await fetch(devtools + '/json/close/' + pdfTab.id);
    await call('Network.setBlockedURLs', { urls: [new URL('/api/*', origin).href, 'https://*/*'] });
    assert.equal(await evaluate('window.attachmentRequests'), 3, 'preview navigates directly instead of downloading in the web app');
    await click('[aria-label="下载附件：proof.pdf"]');
    await check("window.savedAttachment==='proof.pdf'");
    assert.equal(await evaluate('window.attachmentRequests'), 4);
    await call('Emulation.setDeviceMetricsOverride', { width:390, height:844, deviceScaleFactor:1, mobile:false });
    await click(preview);
    await check(`document.querySelector('${lightbox} img')?.naturalWidth===1`);
    await check(`document.querySelector('${lightbox}')?.getBoundingClientRect().right <= innerWidth`);
    await click('[aria-label="关闭大图"]');
    await check(`!document.querySelector('${lightbox}')`);
    await click('[aria-label="下载附件：design.png"]');
    await check("window.savedAttachment==='design.png'");
    await click('[aria-label="全部下载"]');
    await check("window.savedAttachment==='邮件附件.zip'");
    const zipBytes = await evaluate("fetch(window.savedAttachmentUrl).then(r=>r.arrayBuffer()).then(b=>Array.from(new Uint8Array(b)))");
    const { unzipSync } = await import('fflate');
    const zipped = unzipSync(Uint8Array.from(zipBytes));
    assert.deepEqual(Object.keys(zipped).sort(), ['brand.svg', 'design.png', 'proof.pdf']);
    assert.equal(Buffer.from(zipped['proof.pdf']).toString(), 'test');
    await evaluate('window.failImage=true;window.savedAttachment=null');
    await click('[aria-label="全部下载"]');
    await check("!!document.querySelector('.mail-attachment-gallery [role=alert]')");
    assert.equal(await evaluate('window.savedAttachment'), null, 'no partial archive is silently saved');
    await evaluate("sessionStorage.setItem('reader-design-samples','1')");
    await call('Emulation.clearDeviceMetricsOverride');
    await openLetter();
    const card = name => `[...document.querySelectorAll('.mail-attachment-gallery [data-slot=attachment-title]')].find(el=>el.textContent===${JSON.stringify(name)})?.closest('[data-slot=attachment]')`;
    for (const name of ['proof.pdf','layout.ai','art.eps']) {
      await check(`${card(name)}?.querySelector('img')?.naturalWidth===32`);
    }
    await check(`window.designThumbnailRequests.includes('a'.repeat(64)) && !!${card('legacy.ai')}?.querySelector('svg')`);
    assert.equal(await evaluate(`!!${card('legacy.ai')}?.querySelector('img') || !!${card('oversize.pdf')}?.querySelector('img')`), false);
    assert.equal(await evaluate("window.designThumbnailRequests.includes('b'.repeat(64))"), false);
    assert.equal(await evaluate('window.attachmentRequests'), 2, 'derived or unsupported previews never fetch originals');
    const { default: utif } = await import('utif');
    const tiff = Buffer.from(utif.encodeImage(new Uint8Array([0, 0, 0, 255]).buffer, 1, 1));
    const envelope = Buffer.alloc(30);
    envelope.set([0xc5, 0xd0, 0xd3, 0xc6]);
    envelope.writeUInt32LE(envelope.length, 20);
    envelope.writeUInt32LE(tiff.length, 24);
    await evaluate(`window.designOriginal=${JSON.stringify(Buffer.concat([envelope,tiff]).toString('base64'))}`);
    for (const label of ['预览图片：art.eps', '预览 AI 画板：legacy.ai']) {
      await click(`[aria-label="${label}"]`);
      await check(`document.querySelector('${lightbox} img')?.naturalWidth===1`);
      await click(`${lightbox} [aria-label="关闭大图"]`);
      await check(`!document.querySelector('${lightbox}')`);
    }
    assert.equal(await evaluate('window.attachmentRequests'), 4, 'manual design previews decode original TIFF data');
    await evaluate('window.invalidDesign=true');
    await click('[aria-label="预览 AI 画板：legacy.ai"]');
    await check("document.querySelector('.mail-attachment-gallery [role=alert]')?.textContent.includes('请下载原件')");
    await click('[aria-label="预览 AI 画板：layout.ai"]');
    await check("document.querySelector('iframe[title=\"layout.ai\"]')?.src.startsWith('blob:')");
    assert.equal(await evaluate('window.attachmentRequests'), 6);
    console.log('PDF, AI, EPS derived thumbnail, unsupported fallback, image lightbox, download, native PDF tab and ZIP verified.');
    break regression;
  }

  if (process.argv.includes('--editor-compat-only')) {
    await openPath('/app/mail');
    await check('!!document.querySelector(".mx-row")');
    const evidence = await evaluate(`(async () => {
      const { localRichBody } = await import('/src/components/editor/rich-text-content.js');
      const { cleanRichHtml } = await import('/src/components/editor/safe-rich-html.js');
      const { cleanMailHtml } = await import('/src/features/mail/clean-mail-html.js');
      const image = 'data:image/png;base64,AAAA';
      const paragraph = { type: 'paragraph', version: 1, children: [
        { type: 'mail-image', version: 1, src: image },
      ] };
      const body = localRichBody({ root: { type: 'root', version: 1, children: [paragraph] } });
      // Lexical 0.45.0 persisted EditorState shape, with a separate legacy image node above.
      // Assert semantic output rather than incidental DOM wrappers from a particular editor release.
      const textNode = (text, format = 0) => ({ detail: 0, format, mode: 'normal', style: '', text, type: 'text', version: 1 });
      const elementNode = (type, children, fields = {}) => ({ children, direction: null, format: '', indent: 0, type, version: 1, ...fields });
      const legacyState = JSON.stringify({root: elementNode('root', [
        elementNode('heading', [textNode('旧版报价')], {tag: 'h2'}),
        elementNode('paragraph', [textNode('你好 🎉 '), textNode('Bold', 1), textNode(' & '), textNode('Italic', 2),
          {type: 'linebreak', version: 1}, elementNode('link', [textNode('Proof link')], {rel: null, target: null, title: null, url: 'https://example.test/proof'})], {textFormat: 0, textStyle: ''}),
        elementNode('list', [elementNode('listitem', [textNode('第一项')], {value: 1}), elementNode('listitem', [textNode('Second')], {value: 2})], {listType: 'number', start: 1, tag: 'ol'}),
        elementNode('list', [elementNode('listitem', [textNode('List item')], {value: 1})], {listType: 'bullet', start: 1, tag: 'ul'}),
        elementNode('quote', [textNode('Previous message')]),
        elementNode('paragraph', [textNode('Thanks, Kevin')], {textFormat: 0, textStyle: ''}),
      ])});
      const legacyBody = localRichBody(legacyState);
      const dirty = '<center><table><tr><td colspan="2">Proof</td></tr></table></center>' +
        '<img src="https://example.test/beacon/" width="1" height="1">' +
        '<img src="/mail-open/' + 'a'.repeat(43) + '.png"><script>untrusted()</script>';
      const basic = cleanRichHtml(dirty);
      const mail = cleanMailHtml(dirty, { imageSource: (src) => src });
      return {
        oldDraftImage: body.querySelector('img')?.getAttribute('src') === image,
        oldRichDraft: {
          heading: legacyBody.querySelector('h2')?.textContent,
          multilingual: legacyBody.textContent.includes('你好 🎉 Bold & Italic'),
          bold: legacyBody.querySelector('b, strong')?.textContent,
          italic: legacyBody.querySelector('i, em')?.textContent,
          linebreak: Boolean(legacyBody.querySelector('br')),
          link: legacyBody.querySelector('a')?.getAttribute('href'),
          ordered: Array.from(legacyBody.querySelectorAll('ol li'), node => node.textContent),
          unordered: legacyBody.querySelector('ul li')?.textContent,
          quote: legacyBody.querySelector('blockquote')?.textContent,
          signature: legacyBody.textContent.endsWith('Thanks, Kevin'),
        },
        basic: basic.clean.body.textContent,
        basicKeptLayout: Boolean(basic.clean.body.querySelector('table, script, img')),
        mailKeptLayout: mail.clean.body.querySelector('td')?.getAttribute('colspan'),
        mailKeptImage: Boolean(mail.clean.body.querySelector('img, script')),
        blockedTrackers: mail.blockedTrackers,
      };
    })()`);
    assert.deepEqual(evidence, {
      oldDraftImage: true,
      oldRichDraft: {
        heading: '旧版报价', multilingual: true, bold: 'Bold', italic: 'Italic', linebreak: true,
        link: 'https://example.test/proof', ordered: ['第一项', 'Second'], unordered: 'List item',
        quote: 'Previous message', signature: true,
      },
      basic: 'Proof', basicKeptLayout: false, mailKeptLayout: '2', mailKeptImage: false, blockedTrackers: 1,
    });
    console.log('Verified Lexical 0.45 legacy rich drafts, images, and independent shared/editor vs mail HTML rules.');
    break regression;
  }

  if (process.argv.includes('--list-date-only')) {
    const rowTime = '.mx-row time';
    for (const width of [1440, 390, 320]) {
      await call('Emulation.setDeviceMetricsOverride', {
        width, height: 900, deviceScaleFactor: 1, mobile: false,
      });
      await openPath('/app/mail');
      await check(`document.querySelectorAll(${JSON.stringify(rowTime)}).length === 2`);
      const labels = await evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(rowTime)}), time => {
        const title = time.closest('.mx-row').querySelector('.mx-msg');
        const subject = title.querySelector('strong').textContent;
        const sender = title.previousElementSibling.getBoundingClientRect();
        const summary = title.getBoundingClientRect();
        const trailing = title.nextElementSibling.getBoundingClientRect();
        const spacing = parseFloat(getComputedStyle(title).getPropertyValue('--spacing'));
        return {
          text: time.textContent,
          expected: subject === 'Today fixture' ? '09:07' : '昨天',
          subject,
          fits: time.getBoundingClientRect().right <= Math.min(window.innerWidth, time.closest('.mx-row').getBoundingClientRect().right),
          titleVisible: title.getBoundingClientRect().width > 0,
          columnSpacing: summary.left - sender.right >= spacing * 3 - 1 &&
            trailing.left - summary.right >= spacing * 3 - 1,
        };
      })`);
      assert.deepEqual(labels.map(({subject}) => subject), ['Today fixture', 'Yesterday fixture']);
      for (const {text, expected, fits, titleVisible, columnSpacing} of labels) {
        assert.equal(text, expected);
        assert.equal(fits, true);
        assert.equal(titleVisible, true);
        assert.equal(columnSpacing, true);
      }
      await click(`[data-mail-row-key="${threadId}"]`);
      const stamp = '.mx-thread-card .mx-thread-date time';
      await check('!!document.querySelector(".mx-thread-card[data-open] .mx-thread-date time")');
      const expanded = await evaluate('document.querySelector("' + stamp + '").textContent');
      assert.match(expanded, /^.+ \d{2}:\d{2}$/);
      await click('.mx-thread-trigger');
      await check('document.querySelector(".mx-thread-card:not([data-open]) .mx-thread-date time")?.getBoundingClientRect().width > 0');
      assert.equal(await evaluate('document.querySelector("' + stamp + '").textContent'), expanded.split(' ')[0]);
      console.log('Mail list, expanded and collapsed timestamps fit at', width);
    }
    break regression;
  }

  if (process.argv.includes('--quotes-only')) {
    await openLetter();
    const toggle = 'button[aria-label="显示引用文本"]';
    const hide = 'button[aria-label="隐藏引用文本"]';
    await check(`!!document.querySelector(${JSON.stringify(toggle)})`);
    assert.equal(
      await evaluate(select('#editorial-quote') + '?.textContent'),
      'Current editorial quote',
    );
    assert.equal(await evaluate(select('.gmail_quote') + ' ?? null'), null);
    assert.equal(
      await evaluate(
        `document.querySelector(${JSON.stringify(toggle)}).getAttribute('aria-expanded')`,
      ),
      'false',
    );
    await evaluate(`document.querySelector(${JSON.stringify(toggle)}).focus()`);
    await call('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: ' ',
      code: 'Space',
      text: ' ',
      unmodifiedText: ' ',
      windowsVirtualKeyCode: 32,
    });
    await call('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: ' ',
      code: 'Space',
      windowsVirtualKeyCode: 32,
    });
    const history = "document.querySelector('.mx-mail-quote .mx-provider-message')?.shadowRoot";
    await check(
      history + "?.querySelector('.gmail_quote')?.textContent.includes('Historical quote fixture')",
    );
    assert.equal(
      await evaluate(history + "?.querySelector('script, a[href^=javascript]') ?? null"),
      null,
    );
    await click(hide);
    await check(
      `document.querySelector(${JSON.stringify(toggle)})?.getAttribute('aria-expanded')==='false'`,
    );
    if (process.argv.includes('--render-only')) {
      console.log('Verified quoted history disclosure, keyboard and pointer toggles, and safe rendered body.');
      break regression;
    }
    const cases = await evaluate(`(async () => {
      const {prepareMailReaderDocument} = await import('/src/features/mail/mail-reader-document.js');
      const split = (html) => {const {content,history}=prepareMailReaderDocument(html);return [content.textContent, history?.textContent??null]};
      return [
        split('<p>Hello</p><blockquote>Ordinary quotation</blockquote>'),
        split('<blockquote type="cite">Prior mail only</blockquote>'),
        split('<p>Hello</p><blockquote type="cite">Apple or Thunderbird history</blockquote>'),
        split('<p>Hello</p><div id="divRplyFwdMsg">From:</div><div>Outlook history</div>'),
        split('<p>Hello</p><p class="gmail_quote">Ordinary text with a reused class</p>')
      ];
    })()`);
    assert.deepEqual(cases, [
      ['HelloOrdinary quotation', null],
      ['Prior mail only', null],
      ['Hello', 'Apple or Thunderbird history'],
      ['Hello', 'From:Outlook history'],
      ['HelloOrdinary text with a reused class', null],
    ]);
    console.log(
      'Verified collapsed provider history, keyboard and pointer toggles, safe rendered body, and unclassified quotes left alone.',
    );
    break regression;
  }
  if (process.argv.includes('--signature-only')) {
    const modal = '.mx-mail-compose-dialog[data-open]';
    const editor = modal + ' [contenteditable=true]';
    const setBody = async () => {
      await check(`!!document.querySelector(${JSON.stringify(editor)})`);
      await evaluate(`document.querySelector(${JSON.stringify(editor)}).focus()`);
      await call('Input.insertText', { text: 'Mailbox signature test body' });
    };
    const enter = () =>
      call('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
      });
    const fillRecipient = async () => {
      await check(`!!document.querySelector('${modal} input[aria-label=收件人]')`);
      await evaluate(`document.querySelector('${modal} input[aria-label=收件人]').focus()`);
      await call('Input.insertText', { text: 'recipient@example.test' });
      await enter();
    };
    const byText = (label) =>
      evaluate(
        `[...document.querySelectorAll('${modal} button')].find(el=>el.textContent.trim()===${JSON.stringify(label)}).click()`,
      );
    const send = async (n, expectedKind, signatureCount) => {
      const button = modal + ' button[type=submit]';
      await check(`!!document.querySelector('${button}:not(:disabled)')`);
      await click(button);
      await check(`window.signatureSends.length===${n}`);
      const payload = await evaluate('window.signatureSends.at(-1)');
      assert.equal(payload.kind, expectedKind);
      assert.equal((payload.body.match(/Signature fixture/g) ?? []).length, signatureCount);
      if (signatureCount) assert.match(payload.body, /<strong>Signature fixture<\/strong>/);
      await check(`!document.querySelector('${modal}')`);
      await check(`new Promise((resolve, reject) => {
        const db = indexedDB.open('getrich-mail-drafts');
        db.onerror = () => reject(db.error);
        db.onsuccess = () => {
          const connection = db.result;
          if (!connection.objectStoreNames.contains('drafts')) {
            connection.close();
            resolve(false);
            return;
          }
          const count = connection.transaction('drafts').objectStore('drafts').count();
          count.onsuccess = () => { connection.close(); resolve(count.result === 0); };
          count.onerror = () => { connection.close(); reject(count.error); };
        };
      })`);
      return payload;
    };
    await openPath('/app/mail');
    await click('.mx-write');
    await fillRecipient();
    await setBody();
    const newMail = await send(1, 'new', 1);
    assert.doesNotMatch(newMail.body, /gmail_quote/);

    await openLetter();
    await check(
      "document.querySelector('.mx-mail-quote-toggle')?.getAttribute('aria-expanded')==='false'",
    );
    await click('[data-mail-action=reply]:not(:disabled)');
    await check(`document.querySelector('${modal} .mx-mail-quote-toggle')?.getAttribute('aria-expanded')==='false'`);
    await click(modal + ' .mx-mail-quote-toggle');
    await check(`document.querySelector('${modal} .mx-provider-message')?.innerText.includes("Full content")`);
    await setBody();
    const standardReply = await send(1, 'reply', 0);
    const replyTree = await evaluate(`(async () => {
      const {buildMailOriginalQuote} = await import('/src/features/mail/mail-original-quote.ts');
      const {buildCidContent} = await import('/src/features/mail/mail-rich-content.ts');
      const {prepareMailReaderDocument} = await import('/src/features/mail/mail-reader-document.ts');
      const first = window.signatureSends[0].body;
      const reply = (body, text, email='author@example.test') => {
        const quote = buildMailOriginalQuote({body,timestamp:1800000000,from:[{name:'Author',email}]},'reply');
        return buildCidContent({body:text,signature:'<p>Current signature</p>',cleanQuotedHtml:quote.body},'fixture').html;
      };
      const second = reply(first, 'Newest response');
      const third = reply(second, 'Another message');
      const inspect = html => {
        const doc = new DOMParser().parseFromString(html,'text/html');
        const top = doc.body.querySelectorAll(':scope > div.gmail_quote.gmail_quote_container');
        const header = top[0]?.querySelector(':scope > div.gmail_attr');
        const previous = top[0]?.querySelector(':scope > blockquote.gmail_quote');
        const {content,history} = prepareMailReaderDocument(html);
        return {top:top.length,tags:[...doc.body.children].map(n=>n.tagName),header:header?.textContent,
          address:header?.querySelector('a')?.getAttribute('href'),previous:previous?.textContent,
          visible:content.textContent,hidden:history?.textContent,nested:previous?.querySelectorAll('div.gmail_quote_container').length};
      };
      const overBudget = [
        'x'.repeat(1_500_001), '<br>'.repeat(12_001), '<table><tr>'+'<td></td>'.repeat(4_001)+'</tr></table>',
      ].map(body=>buildMailOriginalQuote({body,from:[]},'reply')===null);
      return {first:inspect(first),second:inspect(second),third:inspect(third),overBudget,
        unsafe:inspect(reply('<blockquote>Editorial</blockquote>','Body','test@example.test?bcc=other@example.test')).address};
    })()`);
    for (const part of [replyTree.first,replyTree.second,replyTree.third]) {
      assert.equal(part.top,1);
      assert.deepEqual(part.tags,['DIV','BR','DIV']);
      assert.match(part.header,/^On [A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2}, \d{4} at \d{1,2}:\d{2} [AP]M .+ <[^>]+> wrote:$/);
      assert.ok(part.hidden.includes(part.header) && part.hidden.includes('Full content'));
      assert.doesNotMatch(part.visible,/wrote:|Full content/);
    }
    assert.deepEqual(replyTree.overBudget,[true,true,true]);
    assert.equal(replyTree.first.address,'mailto:sender@example.test');
    assert.match(replyTree.first.previous,/Full content/);
    assert.match(replyTree.second.visible,/Newest response[\s\S]*Current signature/);
    assert.match(replyTree.third.hidden,/Newest response[\s\S]*Current signature/);
    assert.equal(replyTree.third.nested,replyTree.first.nested+2);
    assert.equal(replyTree.unsafe,undefined);
    assert.doesNotMatch(standardReply.body, /mail-open|beacon\.png|cid:logo|javascript:|Unsafe fixture/);
    assert.deepEqual(standardReply.files, []);
    assert.equal(standardReply.thread, threadId);
    assert.equal(standardReply.message, messageId);
    await click('[data-mail-action=reply]:not(:disabled)');
    await setBody();
    await byText('添加签名');
    await byText('不附加原文');
    const noQuoteReply = await send(2, 'reply', 1);
    assert.doesNotMatch(noQuoteReply.body, /<blockquote>|Full content/);

    await click('[data-mail-action=forward]:not(:disabled)');
    await check(`document.querySelector('${modal} .mx-provider-message')?.innerText.includes('From: Sender <sender@example.test>')`);
    await check(`document.querySelector('${modal} .mx-file-chips')?.innerText.includes('proof.pdf')`);
    await fillRecipient();
    await setBody();
    await byText('添加签名');
    await evaluate('window.failForwardAttachment=true');
    await click(modal + ' button[type=submit]:not(:disabled)');
    await check(`document.querySelector('${modal}')?.innerText.includes('邮件未发送')`);
    assert.equal(await evaluate('window.signatureSends.length'), 2);
    await evaluate('window.failForwardAttachment=false');
    const forwarded = await send(3, 'forward', 1);
    assert.ok(forwarded.body.indexOf('Signature fixture') < forwarded.body.indexOf('<blockquote'));
    assert.match(forwarded.body, /Forwarded message/);
    assert.match(forwarded.body, /<strong>From:<\/strong> Sender &lt;sender@example.test&gt;/);
    assert.match(forwarded.body, /<strong>Date:<\/strong> [^<]+\(UTC[+-]00:00\)/);
    assert.match(forwarded.body, /<strong>Subject:<\/strong> Fixture/);
    assert.match(forwarded.body, /<strong>To:<\/strong> first@example.test/);
    assert.match(forwarded.body, /<strong>Cc:<\/strong> CC Fixture &lt;cc@example.test&gt;/);
    assert.match(forwarded.body, /src="cid:logo@example.test"/);
    assert.doesNotMatch(forwarded.body, /Bcc:|mail-open|beacon\.png|javascript:|Unsafe fixture/);
    assert.ok(forwarded.files.some((entry) => entry.filename === 'proof.pdf' && entry.content === 'dGVzdA==' && !entry.content_id));
    assert.ok(forwarded.files.some((entry) => entry.content_id === 'logo@example.test' && entry.content_type === 'image/png'));

    await evaluate(`sessionStorage.setItem('signature-mode','reply');
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith('fcj-cache:mailAccounts:')) localStorage.removeItem(key);
      }`);
    await openLetter();
    await click('[data-mail-action=reply]:not(:disabled)');
    await setBody();
    await send(1, 'reply', 1);
    await click('.mx-write');
    await fillRecipient();
    await setBody();
    await send(2, 'new', 0);
    await evaluate("sessionStorage.setItem('quote-depth','25')");
    await openLetter();
    await click('[data-mail-action=reply]:not(:disabled)');
    await setBody();
    const deepReply = await send(1, 'reply', 1);
    assert.ok(deepReply.body.includes('Oldest message'),'the full history must survive the reader depth limit');
    assert.doesNotMatch(deepReply.body,/已按安全渲染预算截断/);

    await evaluate("sessionStorage.setItem('quote-depth','100')");
    await openLetter();
    await click('[data-mail-action=reply]:not(:disabled)');
    await setBody();
    await check(`document.querySelector('${modal}')?.innerText.includes('可取消附加引用')`);
    await check(`document.querySelector('${modal} button[type=submit]')?.disabled`);
    await byText('不附加原文');
    const unquoted = await send(1, 'reply', 1);
    assert.doesNotMatch(unquoted.body,/gmail_quote|已按安全渲染预算截断/);
    await click('[data-mail-action=forward]:not(:disabled)');
    await fillRecipient();
    await setBody();
    await check(`document.querySelector('${modal}')?.innerText.includes('暂不能转发')`);
    await check(`document.querySelector('${modal} button[type=submit]')?.disabled`);
    assert.equal(await evaluate('window.signatureSends.length'),1);
    console.log(
      'Verified reply quotes and opt-out; English forward headers, scoped original attachment/CID payload and no send on fetch failure; signature HTML exactly once. Provider mocked.',
    );
    break regression;
  }
  await openLetter();
  await assertCenteredContent(evaluate, '.mx-thread-letter');
  await check(
    'document.querySelector(".mx-account-trigger [data-slot=avatar-image]")?.naturalWidth===1',
  );
  assert.equal(await evaluate('window.attachmentRequests'), 0);
  await click('[aria-label="下载附件：proof.pdf"]');
  await check("window.savedAttachment==='proof.pdf'");
  assert.equal(await evaluate('window.attachmentRequests'), 1);

  const senderAvatar = '.mx-thread-contact-trigger [data-slot="avatar-image"]';
  await check('document.querySelector(' + JSON.stringify(senderAvatar) + ')?.naturalWidth===1');
  await check(
    'document.querySelector(".mx-thread-pill [data-slot=avatar-image]")?.naturalWidth===1',
  );
  await click('.mx-thread-contact-trigger');
  await check('document.querySelector("[role=menu] [data-size=lg] img")?.naturalWidth===1');
  await call('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
  });
  await call('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
  });
  await check('!document.querySelector("[role=menu]")');
  assert.equal(
    await evaluate(select('body') + '.textContent.includes("Fixture document title only")'),
    false,
  );
  const gutters = await evaluate(`(() => {
    const table = ${select('table.letter')};
    const inner = table.getBoundingClientRect();
    const outer = table.parentElement.getBoundingClientRect();
    return { left: inner.left - outer.left, right: outer.right - inner.right };
  })()`);
  assert.ok(
    gutters.left > 10 && Math.abs(gutters.left - gutters.right) <= 1,
    JSON.stringify(gutters),
  );

  assert.equal(await evaluate(select('td[colspan="2"]') + '.textContent'), 'Shine by design');
  assert.equal(await evaluate(select('table.letter') + '.getAttribute("cellpadding")'), '12');
  assert.equal(await evaluate(style('.hero td', 'color')), 'rgb(26, 115, 232)');
  assert.equal(await evaluate(style('.hero td', 'backgroundColor')), 'rgb(241, 237, 229)');
  assert.equal(await evaluate(style('.hero td', 'backgroundImage')), 'none');
  assert.equal(await evaluate(style('.hero td', 'fontSize')), '24px');
  assert.equal(await evaluate(style('.hero td', 'paddingTop')), '17px');
  assert.equal(await evaluate(reader + '.querySelectorAll("img").length'), 1);
  assert.equal(
    await evaluate('getComputedStyle(document.querySelector(".mx-provider-message")).display'),
    'block',
  );
  await call('Emulation.setDeviceMetricsOverride', {
    width: 540,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await check(style('.hero td', 'fontSize') + "==='18px'");
  await check('document.querySelector(' + JSON.stringify(senderAvatar) + ')?.naturalWidth===1');
  await evaluate("document.documentElement.classList.add('dark')");
  await click('.mx-thread-contact-trigger');
  await check('document.querySelector("[role=menu] [data-size=lg] img")?.naturalWidth===1');
  await call('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
  });
  await call('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
  });
  await evaluate("document.documentElement.classList.remove('dark')");
  await call('Emulation.setDeviceMetricsOverride', {
    width: 2300,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });

  await evaluate("sessionStorage.setItem('reader-images','on')");
  await openLetter();
  await check('!!' + select('img[alt=hero]'));
  assert.equal(await evaluate(select('img[alt=hero]') + '.referrerPolicy'), 'no-referrer');
  assert.equal(await evaluate(reader + '.querySelectorAll("img").length'), 2);
  assert.equal(await evaluate(style('.hero td', 'backgroundImage')), 'none');
  await evaluate(
    'Array.from(document.querySelectorAll("button")).find((button) => button.textContent.trim()==="写邮件").click()',
  );
  await check(
    'document.querySelector(".mx-mail-compose-dialog [data-slot=avatar-image]")?.naturalWidth===1',
  );
  await evaluate("sessionStorage.setItem('avatar-fallback','on')");
  await openLetter();
  const fallback = '.mx-thread-contact-trigger [data-slot="avatar-fallback"]';
  await check('document.querySelector(' + JSON.stringify(fallback) + ')?.textContent==="S"');
  const gradient = await evaluate(
    'getComputedStyle(document.querySelector(' + JSON.stringify(fallback) + ')).backgroundImage',
  );
  assert.ok(gradient.includes('linear-gradient') && gradient.includes('radial-gradient'));
  await click('.mx-thread-contact-trigger');
  assert.equal(
    await evaluate(
      'getComputedStyle(document.querySelector("[role=menu] [data-slot=avatar-fallback]")).backgroundImage',
    ),
    gradient,
  );
  await call('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
  });
  await call('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
  });
  await openLetter();
  assert.equal(
    await evaluate(
      'getComputedStyle(document.querySelector(' + JSON.stringify(fallback) + ')).backgroundImage',
    ),
    gradient,
  );
  await call('Emulation.setDeviceMetricsOverride', {
    width: 540,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await evaluate("document.documentElement.classList.add('dark')");
  const darkGradient = await evaluate(
    'getComputedStyle(document.querySelector(' + JSON.stringify(fallback) + ')).backgroundImage',
  );
  assert.ok(darkGradient.includes('linear-gradient'));
  assert.notEqual(darkGradient, gradient);
  await openPath('/app/settings/mail?gmail=connected');
  const successText = '邮箱授权成功，已自动保存。';
  await check('document.body.textContent.includes(' + JSON.stringify(successText) + ')');
  const successAt = Date.now();
  await check('!document.body.textContent.includes(' + JSON.stringify(successText) + ')');
  assert.ok(
    Date.now() - successAt >= 2700,
    'authorization success must remain visible for three seconds',
  );
  console.log(
    'Verified live mailbox fixture: sender/contact/own/sidebar/composer avatars, dark/narrow menus, authored styles, responsive rules, CID, remote-image preference, and isolated layout.',
  );
} finally {
  try { await browser?.close(); } finally { cspServer?.close(); }
}
