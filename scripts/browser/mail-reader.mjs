import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const origin = new URL(process.env.GETRICH_PREVIEW_URL || 'http://localhost:4178');
assert.ok(['localhost', '127.0.0.1'].includes(origin.hostname), 'Use an isolated loopback preview');
const folder = await mkdtemp(join(tmpdir(), 'getrich-mail-reader-'));
const chrome = spawn(
  process.env.CHROME_BINARY ||
    (process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : 'chromium'),
  [
    '--headless',
    '--no-first-run',
    '--disable-background-networking',
    '--remote-debugging-port=0',
    '--user-data-dir=' + folder,
    'about:blank',
  ],
  { stdio: 'ignore' },
);
let ws;
regression: try {
  let dev;
  for (let n = 0; n < 50; n++) {
    try {
      dev = (await readFile(join(folder, 'DevToolsActivePort'), 'utf8')).split('\n')[0];
      break;
    } catch {
      await wait(100);
    }
  }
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
        ws.removeEventListener('message', read);
        if (msg.error) fail(msg.error);
        else ok(msg.result);
      };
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
  await call('Page.enable');
  await call('Network.enable');
  await call('Network.setBlockedURLs', { urls: [new URL('/api/*', origin).href, 'https://*/*'] });
  await call('Emulation.setDeviceMetricsOverride', {
    width: 2300,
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
  const readerImagePolicy = process.argv.includes('--reader-image-policy');
  const extraCidIds = readerImagePolicy ? Array.from({ length: 7 }, (_, i) => `extra+${i}@fixture.test`) : [];
  const progressiveImageFixture = extraCidIds.map((cid, i) =>
    `<img src="CID:${encodeURIComponent(cid)}" alt="inline-extra-${i}">`,
  ).join('');
  const historyImageFixture = readerImagePolicy
    ? '<blockquote type="cite">Earlier customer message<img alt="history-fixture" src="https://cdn.getrich-check.com/history.png"><img alt="inline-history" src="cid:quoted@fixture.test"></blockquote>'
    : '';
  const accountId = 'a'.repeat(64);
  const threadId = '00000000-0000-4000-8000-000000000001';
  const messageId = 'c'.repeat(64);
  const attachmentId = 'd'.repeat(64);
  const longMotionFixture = process.argv.includes('--thread-motion-only')
    ? Array.from({ length: 31 }, (_, index) => `<p>第 ${index + 1} 段：样品审核，纸张规格、色差和工期确认。Please compare paper finish and ink before confirming this proof.</p>`).join('')
    : '';
  const stableLogoHeight = process.argv.includes('--thread-motion-only') ? ' height="144"' : '';
  const markup = `<html><head><title>Fixture document title only</title><style>
 .hero > td {background-color: #f1ede5; font-size:24px; padding: 17px}
 .hero td {background-image:url(https://cdn.getrich-check.com/css-probe.png)}
 :host {display:none}
 @media (max-width: 600px) {.hero td {font-size:18px}}
 </style></head><body><table width="100%"><tr><td align="center" style="display:block"><table class="letter" width="100%" style="max-width:600px" cellspacing="0" cellpadding="12"><tbody><tr class="hero"><td colspan="2" style="color:#1a73e8;text-align:center">Shine by design</td></tr></tbody></table></td></tr></table><img alt="hero" src="https://cdn.getrich-check.com/hero.png"><img src="cid:logo@example.test" width="144"${stableLogoHeight} alt="Logo"><img width="1" height="1" src="https://cdn.getrich-check.com/beacon.png"><img alt="own-pixel" src="https://app.getrich-check.com/mail-open/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png"><hr><p>Full content</p>${longMotionFixture}${replyFixture}${progressiveImageFixture}${historyImageFixture}</body></html>`;
  await call('Page.addScriptToEvaluateOnNewDocument', {
    source: `{
 const email='unread-qa@example.test';
 const account=${JSON.stringify(accountId)};
 const thread=${JSON.stringify(threadId)};
 const message=${JSON.stringify(messageId)};
 const attachment=${JSON.stringify(attachmentId)};
 const picture='e'.repeat(64);
 const vector='f'.repeat(64);
 const attachmentAudit=${process.argv.includes('--attachments-only')};
 const svgFixture='<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" fill="blue"/></svg>';
 window.attachmentLimits=[];
 sessionStorage.setItem('fcj-demo-session-v1',JSON.stringify({email}));
 const key='fcj-account-profile:'+email;
 if(!localStorage.getItem(key)) localStorage.setItem(key,JSON.stringify({dataSource:'live'}));
 window.attachmentRequests=0;
 window.cidRequests=[];
 window.translationRequests=[];
 window.mailBodyReads=0;
 window.signatureSends=[];
 window.threadActions=[];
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
   if(u.pathname==='/api/account/session') return Promise.resolve(Response.json({email,isSuperAdmin:${process.argv.includes('--translation-only')}}));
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
   if(u.pathname==='/api/integrations/nylas/status') return Promise.resolve(Response.json({trackingAvailable:false,callbackUrl:'',configured:{name:'Fixture',applicationId:'fixture',region:'us',accounts:[{email:'first@example.test',provider:'google'}]}}));
   if(u.pathname==='/api/account/mail-preferences') return Promise.resolve(Response.json({
     mailRemoteImagesEnabled: sessionStorage.getItem('reader-images')==='on',
     mailRemoteImagesMode:sessionStorage.getItem('reader-images')==='on'?'always':sessionStorage.getItem('reader-images')==='never'?'never':'manual',mailOpenTrackingEnabled:false,mailBlockTrackersEnabled:true,
     mailNotificationsEnabled:false,mailNotificationScope:'all',mailNotificationPreview:true,mailNotificationSound:false,
     quietHoursEnabled:false,quietHoursStart:'22:00',quietHoursEnd:'08:00',browserNotificationsEnabled:false,
     mailDefaultSendAccount:'primary',mailDefaultReplyMode:'reply',mailUndoSendSeconds:0,mailAutoArchiveOnSend:false,mailBlockedSenders:[]
   }));
   if(u.pathname.endsWith('/mail/accounts'))
     return Promise.resolve(Response.json({accounts:[{id:account,email:'first@example.test',provider:'google',canWrite:true,signatureHtml:'<p><strong>Signature fixture</strong></p>',defaultNewSignature:sessionStorage.getItem('signature-mode')!=='reply',defaultReplySignature:sessionStorage.getItem('signature-mode')==='reply'},{id:'b'.repeat(64),email:'second@example.test',provider:'google'}]}));
   if(u.pathname.endsWith('/mail/archive') || u.pathname.endsWith('/mail/unread')) {
     if(method!=='POST'||u.searchParams.get('account')!==account) throw Error('Unscoped thread mutation');
     const payload=await readPayload();
     if(payload.thread!==thread) throw Error('Wrong thread in mutation');
     const action=u.pathname.split('/').pop();
     window.threadActions.push(action);
     if (action==='unread') window.mailReadChecks.push(payload);
     return Promise.resolve(Response.json(action==='archive'?{archived:true}:{unread:payload.unread}));
   }
   if(u.pathname.endsWith('/mail/send')) {
     if(method!=='POST'||u.searchParams.get('account')!==account) throw Error('Unscoped test send');
     window.signatureSends.push(await readPayload());
     return Promise.resolve(Response.json({sent:true}));
   }
   if(u.pathname.endsWith('/mail/inbox')) {
     if (${process.argv.includes('--list-skeleton-only')} && !window.releaseMailList) {
       await new Promise((resolve) => { window.releaseMailList = resolve; });
     }
     const row={id:thread,subject:'Fixture',unread:true,starred:false,hasAttachments:true,snippet:'One thread only',timestamp:1800000000,participants:[{name:'Fixture',email:'fixture@example.test'}],count:1};
     const today = new Date();
     today.setHours(9, 7, 0, 0);
     const yesterday = new Date(today);
     yesterday.setDate(yesterday.getDate() - 1);
     const threads = ${process.argv.includes('--list-date-only')} ? [
       {...row, id:'00000000-0000-4000-8000-000000000002', subject:'Today fixture', timestamp:Math.floor(today.getTime()/1000)},
       {...row, subject:'Yesterday fixture', timestamp:Math.floor(yesterday.getTime()/1000)},
     ] : [row];
     return Promise.resolve(Response.json({threads,nextCursor:null}));
   }
   if(u.pathname.endsWith('/mail/total-count')) return Promise.resolve(Response.json({totalCount:1}));
   if(u.pathname.endsWith('/mail/unread-count')) return Promise.resolve(Response.json({unreadCount:1}));
   if(u.pathname.endsWith('/mail/contact-picture')) return Promise.resolve(Response.json({url:
     sessionStorage.getItem('avatar-fallback')!=='on' && ['sender@example.test','first@example.test'].includes(u.searchParams.get('email'))
       ? 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII='
       : null}));
   const original={id:message,sent:sessionStorage.getItem('reader-sent')==='yes',bodyMissing:false,truncated:false,from:[{email:sessionStorage.getItem('reader-from-self')?'first@example.test':'sender@example.test',name:'Sender'}],replyTo:[{email:'reply@example.test',name:'Reply Desk'}],to:[{email:'first@example.test',name:''}],cc:${process.argv.includes('--signature-only')} ? [{email:'cc@example.test',name:'CC Fixture'}] : [],subject:'Fixture',timestamp:1800000000,snippet:'Preview',inlineIds:${JSON.stringify(['logo@example.test', ...extraCidIds, ...(readerImagePolicy ? ['quoted@fixture.test'] : [])])},body:${JSON.stringify(markup)},files:['proof.pdf'],attachments:[{id:attachment,filename:'proof.pdf',contentType:'application/pdf',byteSize:4}]};
   if (attachmentAudit) original.attachments.push(
     {id:picture,filename:'design.png',contentType:'image/png',byteSize:68},
     {id:vector,filename:'brand.svg',contentType:'image/svg+xml',byteSize:svgFixture.length},
   );
   if(u.pathname.endsWith('/mail/thread-route'))return Promise.resolve(Response.json({account,thread:{id:thread,subject:'Fixture',unread:true,starred:false}}));
   if(u.pathname.endsWith('/mail/sync-status')) {
     if (${process.argv.includes('--visible-read-only')}) {
       const tick=window.mailReadTick ?? 0;
       window.mailReadPolled=tick;
       return Response.json({enabled:true,state:'complete',syncedCount:1+tick,totalCount:null,lastCompletedAt:new Date(1800000000000+tick*1000).toISOString()});
     }
     return Response.json({enabled:false,state:'idle',syncedCount:0,totalCount:null,lastCompletedAt:null});
   }
   if(u.pathname.endsWith('/mail/thread')) {
     const visibilityAudit=${process.argv.includes('--visible-read-only')};
     const first={...original,body:'',bodyMissing:true,...(visibilityAudit?{unread:false}:{})};
     const later=(window.mailReadFixture ?? []).map(({id, unread, outgoing},i)=>({
       ...first,id,unread,sent:outgoing===true,subject:'Arrival '+i,timestamp:1800000001+i
     }));
     return Promise.resolve(Response.json({messages:[first,...(visibilityAudit?later:[])],nextCursor:null}));
   }
   if(u.pathname.endsWith('/mail/inline-image') && sessionStorage.getItem('reader-cid-fail')) {
     return Response.json({error:'provider_unavailable'},{status:502});
   }
   if(u.pathname.endsWith('/mail/inline-image')) {
     window.cidRequests.push(u.searchParams.get('cid'));
     return Promise.resolve(Response.json({url:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII='}));
   }
   if(u.pathname.endsWith('/mail/attachment')){
     const file=u.searchParams.get('attachment');
     if (u.searchParams.get('account')!==account || u.searchParams.get('thread')!==thread || u.searchParams.get('message')!==message || ![attachment,picture,vector].includes(file)) throw Error('Attachment scope mismatch');
     window.attachmentRequests++;
     window.attachmentLimits.push([file,u.searchParams.get('maxBytes')]);
     if (window.failForwardAttachment) return Response.json({error:'provider_unavailable'},{status:502});
     if(file===vector) return new Response(svgFixture,{headers:{'content-type':'application/octet-stream'}});
     if(file===picture){
       if (window.failImage) return Promise.resolve(Response.json({error:'provider_unavailable'},{status:502}));
       const bytes=Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII='), c=>c.charCodeAt(0));
       return Promise.resolve(new Response(bytes,{headers:{'content-type':'application/octet-stream'}}));
     }
     return Promise.resolve(new Response('test',{headers:{'content-type':'application/octet-stream'}}));
   }
   if(u.pathname.endsWith('/mail/message')){
     window.mailBodyReads++;
     if (${process.argv.includes('--thread-motion-only') || process.argv.includes('--thread-cancel-only')} && !window.releaseMessageBody) {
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
    await click('.mx-thread-trigger');
    await check(select('img[alt=Logo]') + '?.naturalWidth===1');
  };

  if (process.argv.includes('--quote-only-inline')) {
    await openPath('/');
    await check("location.origin===" + JSON.stringify(origin.origin));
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
    await check(`!!${header(beyond)} && ${header(beyond)}.getBoundingClientRect().top>innerHeight`);
    await check('window.mailReadChecks.length===1');
    assert.deepEqual(await evaluate('window.mailReadChecks'), [{thread:threadId,unread:false,message:recent}]);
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

  if (process.argv.includes('--thread-motion-only')) {
    await openPath('/app/mail');
    await click('.mx-row');
    await check("!!document.querySelector('.mx-thread-trigger')");
    await evaluate(`(() => {
      window.cardAnimations = [];
      const animate = Element.prototype.animate;
      Element.prototype.animate = function(frames, timing) {
        const motion = animate.call(this, frames, timing);
        if (this.matches('.mx-thread-card')) {
          const sample = { duration: timing.duration, from: parseFloat(frames[0].height),
            to: parseFloat(frames.at(-1).height), frameDeltas: [] };
          window.cardAnimations.push(sample);
          let previous;
          function record(now) {
            if (previous != null) sample.frameDeltas.push(now - previous);
            previous = now;
            if (motion.playState === 'running' || motion.pending) requestAnimationFrame(record);
          }
          requestAnimationFrame(record);
        }
        return motion;
      };
    })()`);
    const cardHeight = "document.querySelector('.mx-thread-card').getBoundingClientRect().height";
    const trigger = "document.querySelector('.mx-thread-trigger')";
    const closedHeight = await evaluate(cardHeight);
    await click('.mx-thread-trigger');
    await check('typeof window.releaseMessageBody === "function"');
    await check(`${trigger}.getAttribute('aria-busy') === 'true'`);
    await wait(320);
    assert.equal(await evaluate(`${trigger}.getAttribute('aria-expanded')`), 'false');
    assert.equal(await evaluate('window.cardAnimations.length'), 0, 'Cold loading does not start a short expansion');
    const loadingHeight = await evaluate(cardHeight);
    assert.ok(Math.abs(loadingHeight - closedHeight) <= 1, 'Collapsed shell holds its height while waiting');
    await evaluate('window.releaseMessageBody()');
    await check(`${trigger}.getAttribute('aria-expanded') === 'true'`);
    await check(select('img[alt=Logo]') + '?.naturalWidth===1');
    await wait(300);
    const stableHeight = await evaluate(cardHeight);
    const animations = await evaluate('window.cardAnimations');
    assert.equal(animations.length, 1, 'Cold completion runs only one disclosure');
    assert.equal(animations[0].duration, 240);
    assert.ok(animations[0].to - animations[0].from > 900, 'First motion targets the full long body');
    assert.ok(Math.abs(animations[0].to - stableHeight) <= 1, 'Full body settles without a secondary height jump');
    console.log(JSON.stringify({ closedHeight, loadingHeight, firstTarget: animations[0].to, stableHeight,
      secondJump: stableHeight - animations[0].to, durationMs: animations[0].duration,
      maxSampledFrameGapMs: Math.max(0, ...animations[0].frameDeltas) }));
    await click('.mx-thread-trigger');
    await check('window.cardAnimations.length === 2');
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
    assert.equal(await evaluate('window.cardAnimations.length'), 2, 'Reduced motion must not animate');
    assert.equal(await evaluate('window.mailBodyReads'), 1, 'Reopening uses the same cached body');
    await click('.mx-thread-trigger');
    await check(`${trigger}.getAttribute('aria-expanded') === 'false'`);
    await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await evaluate(`(() => {
      window.retargetedHeight = null;
      const set = KeyframeEffect.prototype.setKeyframes;
      KeyframeEffect.prototype.setKeyframes = function(frames) {
        if (this.target?.matches('.mx-thread-card')) window.retargetedHeight = parseFloat(frames.at(-1).height);
        return set.call(this, frames);
      };
      const record = Element.prototype.animate;
      Element.prototype.animate = function(frames, timing) {
        const motion = record.call(this, frames, timing);
        if (this.matches('.mx-thread-card')) {
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const added = document.createElement('div');
            added.style.height = '90px';
            this.querySelector('.mx-thread-content')?.append(added);
          }));
        }
        return motion;
      };
    })()`);
    await click('.mx-thread-trigger');
    await check('window.retargetedHeight > 0');
    await wait(285);
    assert.equal(await evaluate('window.cardAnimations.length'), 3, 'Resize retargets the live animation rather than starting another');
    assert.ok(Math.abs(await evaluate(cardHeight) - await evaluate('window.retargetedHeight')) <= 1);
    console.log('Thread disclosure: stable cold load, one full 240ms motion, cache reuse, resize retarget, and keyboard/reduced motion at 420px.');
    break regression;
  }

  if (process.argv.includes('--thread-cancel-only')) {
    await openPath('/app/mail');
    await click('.mx-row');
    await click('.mx-thread-trigger');
    await check('typeof window.releaseMessageBody === "function"');
    await click('button[aria-label="返回列表"]');
    await check("!!document.querySelector('.mx-row') && window.mailBodyWasAborted");
    await evaluate('window.releaseMessageBody()');
    assert.equal(await evaluate("document.querySelectorAll('.mx-thread-reader').length"), 0);
    await click('.mx-row');
    await click('.mx-thread-trigger');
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

  if (process.argv.includes('--attachment-runtime-only')) {
    await openPath('/');
    await check("location.origin===" + JSON.stringify(origin.origin));
    const { default: utif } = await import('utif');
    const tiff = Buffer.from(utif.encodeImage(new Uint8Array([0, 0, 0, 255]).buffer, 1, 1)).toString('base64');
    const sample = Buffer.from('%PDF-1.7\n').toString('base64');
    const result = await evaluate(`(async () => {
      const { prepareAttachmentPreview } = await import('/src/lib/image-preview.ts');
      const tiff = new Blob([Uint8Array.from(atob(${JSON.stringify(tiff)}), c => c.charCodeAt(0))]);
      const decoded = await prepareAttachmentPreview(tiff, 'tiff', 'image/tiff');
      const { readNylasPdfPreview } = await import('/src/services/integrations/nylas.ts');
      const active = location.origin;
      const routed = [];
      window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
        if (command !== 'desktop_http_request') throw Error('Unexpected test IPC: ' + command);
        routed.push(args);
        return { status: 200, bodyBase64: ${JSON.stringify(sample)}, headers: {'Content-Type':'application/pdf'} };
      }};
      localStorage.setItem('getrich.desktop.activeServer', active);
      const pdf = await readNylasPdfPreview(${JSON.stringify(accountId)},${JSON.stringify(threadId)},${JSON.stringify(messageId)},${JSON.stringify(attachmentId)},new AbortController().signal);
      localStorage.removeItem('getrich.desktop.activeServer');
      return {decoded:decoded.kind, mime:pdf.type, signature:await pdf.text(), routed};
    })()`);
    assert.equal(result.decoded, 'image');
    assert.equal(result.mime, 'application/pdf');
    assert.ok(result.signature.startsWith('%PDF-'));
    assert.equal(result.routed.length, 1);
    const url = new URL(result.routed[0].request.path, origin);
    assert.equal(url.pathname, '/api/integrations/nylas/mail/attachment');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      account: accountId, thread: threadId, message: messageId, attachment: attachmentId, preview: 'pdf',
    });
    console.log('Bounded TIFF worker and desktop authenticated PDF binary request verified in Chromium.');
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
    await click('.mx-thread-trigger');
    await check(select('img[alt=hero]') + '?.referrerPolicy==="no-referrer"');
    await check(`${select('body')}?.textContent.includes('图片加载失败（Logo）')`);
    assert.equal(await evaluate("!!document.querySelector('.mx-mail-quote .mx-provider-message')"), false, 'Quote is not inserted before disclosure');
    await click('button[aria-label="显示引用文本"]');
    await check("document.querySelector('.mx-mail-quote .mx-provider-message')?.shadowRoot?.querySelector('img[alt=history-fixture]')?.referrerPolicy === 'no-referrer'");
    assert.equal(await evaluate(`${notice}.includes('已阻止加载外链图片') || ${notice}.includes('已拦截')`), false);
    console.log('Reader image policy: manual consent, actual failure, CID failure, sent copy, no own pixel, spoofed From and always/never.');
    break regression;
  }

  if (process.argv.includes('--thread-surface-only')) {
    await openPath('/app/mail');
    await click('.mx-row');
    const header = "document.querySelector('.mx-thread-header')";
    await check(`${header} && getComputedStyle(${header}).backgroundImage === 'none'`);
    await click('.mx-thread-trigger');
    await check("!!document.querySelector('.mx-thread-card[data-open] .mx-thread-header')");
    for (const dark of [false, true]) {
      const sameSurface = `(() => {
        document.documentElement.classList.toggle('dark', ${dark});
        const frame = document.createElement('div');
        frame.dataset.slot = 'frame';
        document.body.append(frame);
        const card = getComputedStyle(frame);
        const title = getComputedStyle(${header});
        const same = card.backgroundImage !== 'none' &&
          card.backgroundImage === title.backgroundImage &&
          card.backgroundColor === title.backgroundColor &&
          card.backgroundClip === title.backgroundClip;
        frame.remove();
        return same;
      })()`;
      await check(sameSurface);
    }
    await click('.mx-thread-trigger');
    await check(`getComputedStyle(${header}).backgroundImage === 'none'`);
    console.log('Expanded mail header shares Frame gradient and base color in both themes; collapsed remains clear.');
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
    await check("document.querySelector('.mail-attachment-gallery img')?.naturalWidth===1");
    await check("document.querySelector('.mail-attachment-gallery').textContent.includes('3 个附件 · 179 B')");
    assert.equal(await evaluate("getComputedStyle(document.querySelector('.mail-attachment-gallery [data-slot=attachment-media]')).aspectRatio"), '3 / 2');
    await check("Array.from(document.querySelectorAll('.mail-attachment-gallery img')).map(img=>img.naturalWidth).sort().join(',')==='1,2'");
    assert.equal(await evaluate('window.attachmentRequests'), 2, 'raster and SVG thumbnails are fetched; PDF is not prefetched');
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
    assert.equal(url.pathname, '/api/integrations/nylas/mail/attachment');
    assert.equal(url.searchParams.get('attachment'), attachmentId);
    assert.equal(url.searchParams.get('preview'), 'pdf');
    // The fixture server, not the fetch stub, owns the native PDF navigation.
    await call('Network.setBlockedURLs', { urls: ['https://*/*'] });
    const point = await evaluate(`(() => {
      const a=document.querySelector(${JSON.stringify(pdf)});
      a.scrollIntoView({block:'center'});
      const {x,y,width,height}=a.getBoundingClientRect();
      return {x:x+width/2,y:y+height/2};
    })()`);
    await call('Input.dispatchMouseEvent', { type:'mousePressed', ...point, button:'left', clickCount:1 });
    await call('Input.dispatchMouseEvent', { type:'mouseReleased', ...point, button:'left', clickCount:1 });
    const devtools = 'http://127.0.0.1:' + dev;
    let pdfTab, tabs;
    for (let n = 0; n < 50 && !pdfTab; n++) {
      tabs = await fetch(devtools + '/json/list').then((response) => response.json());
      pdfTab = tabs.find((tab) => tab.type === 'page' && tab.id !== page.id && tab.url === link.href);
      if (!pdfTab) await wait(50);
    }
    assert.ok(pdfTab, `opens the PDF URL in a separate browser tab: ${tabs?.map((tab) => tab.url).join(', ')}`);
    await fetch(devtools + '/json/close/' + pdfTab.id);
    await call('Network.setBlockedURLs', { urls: ['*://*/api/*', 'https://*/*'] });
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
    console.log('3:2 thumbnail, summary, image lightbox, individual download, native PDF tab, ZIP and failure verified.');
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
      const dirty = '<center><table><tr><td colspan="2">Proof</td></tr></table></center>' +
        '<img src="https://example.test/beacon/" width="1" height="1">' +
        '<img src="/mail-open/' + 'a'.repeat(43) + '.png"><script>untrusted()</script>';
      const basic = cleanRichHtml(dirty);
      const mail = cleanMailHtml(dirty, { imageSource: (src) => src });
      return {
        oldDraftImage: body.querySelector('img')?.getAttribute('src') === image,
        basic: basic.clean.body.textContent,
        basicKeptLayout: Boolean(basic.clean.body.querySelector('table, script, img')),
        mailKeptLayout: mail.clean.body.querySelector('td')?.getAttribute('colspan'),
        mailKeptImage: Boolean(mail.clean.body.querySelector('img, script')),
        blockedTrackers: mail.blockedTrackers,
      };
    })()`);
    assert.deepEqual(evidence, {
      oldDraftImage: true, basic: 'Proof', basicKeptLayout: false, mailKeptLayout: '2',
      mailKeptImage: false, blockedTrackers: 1,
    });
    console.log('Verified legacy draft images and independent shared/editor vs mail HTML rules.');
    break regression;
  }

  if (process.argv.includes('--list-date-only')) {
    const rowTime = '.mx-row time';
    for (const width of [1440, 390]) {
      await call('Emulation.setDeviceMetricsOverride', {
        width, height: 900, deviceScaleFactor: 1, mobile: false,
      });
      await openPath('/app/mail');
      await check(`document.querySelectorAll(${JSON.stringify(rowTime)}).length === 2`);
      const labels = await evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(rowTime)}), time => {
        const [year, month, day] = time.dateTime.match(/\\d+/g).map(Number);
        const prefix = year === new Date().getFullYear() ? '' : year + '年';
        const title = time.closest('.mx-row').querySelector('.mx-msg');
        const subject = title.querySelector('strong').textContent;
        const sender = title.previousElementSibling.getBoundingClientRect();
        const summary = title.getBoundingClientRect();
        const trailing = title.nextElementSibling.getBoundingClientRect();
        const spacing = parseFloat(getComputedStyle(title).getPropertyValue('--spacing'));
        return {
          text: time.textContent,
          expected: subject === 'Today fixture' ? '09:07' : prefix + month + '月' + day + '日',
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
      await click('.mx-group:last-child .mx-row');
      await check('!!document.querySelector(".mx-thread-date-collapsed time")');
      assert.match(await evaluate('document.querySelector(".mx-thread-date-collapsed time").textContent'), /^\d{4}年.* GMT.* \d{2}:\d{2}$/);
      await click('.mx-thread-trigger');
      await check('document.querySelector(".mx-thread-date-expanded time")?.getBoundingClientRect().width > 0');
      assert.match(await evaluate('document.querySelector(".mx-thread-date-expanded time").textContent'), /^\d{4}年.* GMT.* \d{2}:\d{2}$/);
      console.log(`Mail dates at ${width}px: ${labels.map(({text}) => text).join(' / ')}; thread includes full date and time`);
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
    await send(1, 'new', 1);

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
    assert.match(standardReply.body, /<blockquote>[\s\S]*Sender &lt;sender@example.test&gt; wrote:[\s\S]*Full content/);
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
        if (key.startsWith('fcj-cache:nylasAccounts:')) localStorage.removeItem(key);
      }`);
    await openLetter();
    await click('[data-mail-action=reply]:not(:disabled)');
    await setBody();
    await send(1, 'reply', 1);
    await click('.mx-write');
    await fillRecipient();
    await setBody();
    await send(2, 'new', 0);
    console.log(
      'Verified reply quotes and opt-out; English forward headers, scoped original attachment/CID payload and no send on fetch failure; signature HTML exactly once. Provider mocked.',
    );
    break regression;
  }
  await openLetter();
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
  await openPath('/app/settings/mail?nylas=connected');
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
  ws?.close();
  chrome.kill();
  await wait(250);
  await rm(folder, { recursive: true, force: true }).catch(() => {});
}
