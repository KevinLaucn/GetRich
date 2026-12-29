import { startIsolatedChromium } from './isolated-chromium.mjs';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const previewOrigin = new URL(process.env.GETRICH_TEST_PREVIEW_ORIGIN || 'http://localhost:4178');
assert(['localhost', '127.0.0.1', '[::1]'].includes(previewOrigin.hostname), 'local preview required');
let browser;
regression: try {
  browser = await startIsolatedChromium({ prefix: 'getrich-mail-sync-' });
  const ws = browser.socket;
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
  const runtimeErrors = [];
  if (process.argv.includes('--partial-classified-only')) {
    await call('Runtime.enable');
    ws.addEventListener('message', ({ data }) => {
      const event = JSON.parse(data);
      if (event.method === 'Runtime.exceptionThrown') {
        runtimeErrors.push(event.params.exceptionDetails.exception?.description ?? event.params.exceptionDetails.text);
      }
    });
  }
  await call('Network.setBlockedURLs', { urls: [previewOrigin.origin + '/api/*', 'https://*/*'] });
  await call('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await call('Page.addScriptToEvaluateOnNewDocument', {
    source: `{
      const email='mail-sync@example.test';
      const auditSkeleton = ${process.argv.includes('--skeleton-audit') || process.argv.includes('--inbox-skeleton-only')};
      const auditMailPreferences = ${process.argv.includes('--mail-preferences-only') || process.argv.includes('--default-sender-menu-only')};
      const auditClaims = ${process.argv.includes('--notification-claims-only')};
      const auditNotifications = auditClaims || ${process.argv.includes('--notifications-only')};
      const auditPartialInbox = ${process.argv.includes('--partial-classified-only')};
      const auditHistorySearch = ${process.argv.includes('--history-search-only')};
      window.historySearchReads = [];
      window.historyStarWrites = 0;
      window.historyStarred = false;
      const historyReleases = new Map();
      window.releaseHistorySearch = term => historyReleases.get(term)?.();
      if (!auditSkeleton) sessionStorage.setItem('fcj-demo-session-v1', JSON.stringify({email}));
      localStorage.setItem('fcj-account-profile:'+email, JSON.stringify({dataSource:sessionStorage.getItem('fixture-mode')||'live'}));
      const accounts=[
        {id:'a'.repeat(64), email:'first@example.test', provider:'google', ...(auditHistorySearch ? {canWrite:true} : {}), canSetSenderName:true, canSetSenderDefaults:true, canSetSignature:true, canDisconnect:true, signatureHtml:'<p>Thanks!</p>', ...JSON.parse(sessionStorage.getItem('speaker-fixture')||'{}')},
        {id:'b'.repeat(64), email:'second@example.test', provider:'imap', canSetSenderName:true},
      ];
      const mailboxName = id => id === 'a'.repeat(64) ? 'mailbox-a' : id === 'b'.repeat(64) ? 'mailbox-b' : id;
      const fixtureKey='sync-fixtures';
      const original={
        'mailbox-a':{state:'running',syncedCount:6,totalCount:10,lastCompletedAt:null},
        'mailbox-b':{state:'running',syncedCount:83,totalCount:null,lastCompletedAt:null}
      };
      if(!sessionStorage.getItem(fixtureKey)) sessionStorage.setItem(fixtureKey, JSON.stringify(original));
      window.changeSync=(id, value)=> {
        const saved=JSON.parse(sessionStorage.getItem(fixtureKey));
        saved[id]=value;
        sessionStorage.setItem(fixtureKey,JSON.stringify(saved));
        document.dispatchEvent(new Event('visibilitychange'));
      };
      window.liveMailRequests=0;
      window.retryCalls=[];
      window.resyncCalls=[];
      const deferDetails = ${process.argv.includes('--connection-layout-only')};
      const pendingDetails = {};
      const replyDetails = (key, value) => deferDetails
        ? new Promise(resolve => { pendingDetails[key] = () => resolve(Response.json(value)); })
        : Promise.resolve(Response.json(value));
      window.hasPendingDetails = () => Boolean(pendingDetails.grant && pendingDetails.webhook);
      window.finishDetails = key => pendingDetails[key]();

      window.disconnectCalls=[];
      const pendingSkeleton = {};
      const replySkeleton = (key, value) => auditSkeleton
        ? new Promise(resolve => { pendingSkeleton[key] = () => resolve(Response.json(value)); })
        : Promise.resolve(Response.json(value));
      window.finishSkeleton = key => pendingSkeleton[key]();
      if (auditNotifications) {
        window.notifications = [];
        window.claims = [];
        window.approvals = new Set();
        window.waiters = new Map();
        window.offer = (event, allow) => {
          const receipt = crypto.randomUUID();
          if (allow) window.approvals.add(receipt);
          const [resolve] = window.waiters.keys();
          window.waiters.delete(resolve);
          resolve(Response.json({event:{...event,receipt}}));
        };
        window.notificationJsErrors = [];
        window.addEventListener('error', e => window.notificationJsErrors.push(e.message));
        window.previewReads = [];
        window.previewRevision = 0;
        window.notificationAvatarRequests = 0;
        window.playedSounds = 0;
        window.permissionRequests = 0;
        window.fakeForeground = window.top === window;
        document.hasFocus = () => window.fakeForeground;
        window.Notification = class {
          static permission = auditClaims ? 'granted' : 'default';
          static async requestPermission() {
            window.permissionRequests++;
            this.permission = 'granted';
            return 'granted';
          }
          constructor(title, options) {
            if (window.rejectNative === 'throw') throw Error('Synthetic notification failure');
            if (window.rejectNative === 'error') {
              queueMicrotask(()=>{ this.onerror?.(); this.onerror?.(); });
              return;
            }
            window.notifications.push({title,...options});
          }
        };
        window.AudioContext = class {
          state = 'running';
          currentTime = 0;
          createOscillator() {
            return {frequency:{setValueAtTime(){}},connect(){},start(){window.playedSounds++},stop(){},disconnect(){}};
          }
          createGain() {
            return {gain:{setValueAtTime(){},exponentialRampToValueAtTime(){}},connect(){},disconnect(){}};
          }
        };
      }
      if (auditNotifications) {
        window.fixturePushEnabled = false;
        window.receipts = [];
        window.streams = [];
        const seen = new Set();
        const endpoint = 'https://fcm.googleapis.com/fcm/send/fixture';
        const getRegistration = navigator.serviceWorker.getRegistration.bind(navigator.serviceWorker);
        navigator.serviceWorker.getRegistration = (...args) => !window.fixturePushEnabled ? getRegistration(...args) : Promise.resolve({
          scope:new URL('/app/', location.origin).href,
          pushManager:{ getSubscription:async()=>({endpoint, options:{applicationServerKey:new Uint8Array([1,2,3]).buffer}}) },
          active:{scriptURL:new URL('/mail-push-sw.js', location.origin).href, state:'activated', postMessage:({type,id},[port])=>{
            if(type==='mail-alert-commit') { port.postMessage(true); return; }
            if(type==='mail-alert-release') { seen.delete(id); port.postMessage(true); return; }
            const first=!seen.has(id); seen.add(id); port.postMessage(first);
          }},
        });
        window.EventSource=class extends EventTarget {
          constructor(url) { super(); this.url=url; window.streams.push(this); }
          close() { this.closed=true; }
          offer(data) { if (!this.closed) this.dispatchEvent(new MessageEvent('mail',{data:JSON.stringify(data)})); }
        };
      }
      window.syncBatchReads = [];
      const native=window.fetch;
      window.fetch=async (uri,init) => {
        const originalInit=init;
        const url=new URL(uri instanceof Request ? uri.url : uri,location.origin);
        if(uri instanceof Request && url.pathname.startsWith('/api/')) {
          init={method:uri.method, body:uri.body ? await uri.clone().text() : undefined, ...init};
        }
        const account=mailboxName(url.searchParams.get('account'));
        const route=url.pathname;
        if(route==='/api/account/notifications/wait') {
          if(!auditClaims) return Response.json({error:'missing_route'},{status:404});
          if(window.simulateOutage) {
            window.simulateOutage=false;
            window.outageSeen=true;
            return Response.json({error:'not_available'},{status:503});
          }
          const signal = init?.signal ?? uri.signal;
          return new Promise((resolve,reject)=>{
            const abort=()=>{window.waiters.delete(resolve);reject(new DOMException('Cancelled','AbortError'));};
            if(signal?.aborted) return abort();
            window.waiters.set(resolve,JSON.parse(init.body).surface);
            signal?.addEventListener('abort', abort, {once:true});
          });
        }
        if(auditClaims && route==='/api/account/notifications/claim') {
          const req=JSON.parse(init.body);
          window.claims.push(req);
          if (window.holdClaim) await new Promise(resolve => { window.resumeClaim=resolve; });
          return Response.json({accepted:req.accept && window.approvals.delete(req.receipt)});
        }
        if(route.startsWith('/api/mail/')) window.liveMailRequests++;
        if(route==='/api/account/session') {
          const value={email,isSuperAdmin:sessionStorage.getItem('mail-admin-fixture')==='yes'};
          if (window.sessionRead) return Promise.resolve(Response.json(value));
          window.sessionRead=true;
          return replySkeleton('session',value);
        }
        if(auditNotifications && route==='/api/account/mail-push') {
          if(!window.fixturePushEnabled) return Promise.resolve(Response.json({},{status:404}));
          return crypto.subtle.digest('SHA-256',new TextEncoder().encode('https://fcm.googleapis.com/fcm/send/fixture')).then(
            bytes=>Response.json({publicKey:'AQID',endpointHash:[...new Uint8Array(bytes)].map(x=>x.toString(16).padStart(2,'0')).join('')})
          );
        }
        if(auditNotifications && route.endsWith('/mail-push/foreground/ack')) {
          window.receipts.push(JSON.parse(init.body).receipt);
          return Promise.resolve(Response.json({accepted:true}));
        }
        if(route==='/api/account/mail-preferences') {
          if(auditClaims && window.top===window && init?.method!=='PATCH') {
            window.prefsReads=(window.prefsReads ?? 0)+1;
            if(window.prefsReads<=2) return Response.json({error:'database_unavailable'},{status:503});
          }
          if(auditNotifications || auditMailPreferences) {
            const hour = new Date().getHours();
            const clock = value => String(value % 24).padStart(2, '0') + ':00';
            const stored=JSON.parse(sessionStorage.getItem('notification-fixture')||'null') ?? {
              mailRemoteImagesEnabled:false, mailRemoteImagesMode:'manual', mailOpenTrackingEnabled:auditClaims,
              mailBlockTrackersEnabled:true, mailBlockedSenders:[], mailAutoArchiveOnSend:false,
              mailDefaultReplyMode:'reply', mailDefaultSendAccount:'primary', mailUndoSendSeconds:5,
              mailNotificationsEnabled:true, chatNotificationsEnabled:true, taskNotificationsEnabled:true,
              mailNotificationScope:'all', mailNotificationPreview:true,
              mailNotificationSound:auditClaims, quietHoursEnabled:false, quietHoursStart:clock(hour),
              quietHoursEnd:clock(hour+1), browserNotificationsEnabled:auditClaims,
            };
            if(init?.method==='PATCH') {
              Object.assign(stored,JSON.parse(init.body));
              sessionStorage.setItem('notification-fixture',JSON.stringify(stored));
            }
            return Promise.resolve(Response.json(stored));
          }
          return replySkeleton('preferences',{mailRemoteImagesEnabled:true});
        }
        if(route==='/api/integrations/gmail') return Promise.resolve(Response.json({
          configured:{name:'Gmail', applicationId:'fixture', region:'us', accounts:[]},
          trackingAvailable:false, callbackUrl:location.origin+'/api/integrations/gmail/callback'
        }));
        if(route.endsWith('/mail/accounts')) return replySkeleton('accounts',{accounts:accounts.filter(a=>!sessionStorage.getItem('removed:'+mailboxName(a.id)))});
        if(auditNotifications && route.endsWith('/mail/contact-picture')) {
          if(url.searchParams.get('email')==='sender@example.test') {
            window.notificationAvatarRequests++;
            if(window.deferNotificationAvatar) return new Promise(()=>{});
          }
          return Promise.resolve(Response.json({url:null,source:'initials'}));
        }
        if(route.endsWith('/mail/notification-preview')) {
          window.previewReads.push(account);
          return Promise.resolve(Response.json({messages:[{
            id:account+'-message-'+window.previewRevision, timestamp:1800000000+window.previewRevision,
            sender:'Fixture sender', senderEmail:'sender@example.test', subject:'Fixture subject', snippet:'Fixture snippet',
            threadId:'ad047648-059b-4c92-8c39-e15fa4cc564a',
          }]}));
        }
        if(auditNotifications && route.endsWith('/mail/thread-route')){
          window.notificationThreadRequests = (window.notificationThreadRequests || 0) + 1;
          const id=url.searchParams.get('thread');
          if(id!=='ad047648-059b-4c92-8c39-e15fa4cc564a') throw Error('Wrong notification thread');
          return Promise.resolve(Response.json({account:accounts[0].id,thread:{id,subject:'Notification thread fixture',unread:false,starred:false}}));
        }
        if(auditNotifications && route.endsWith('/mail/thread')){
          return Promise.resolve(Response.json({messages:[],nextCursor:null}));
        }
        if(route.endsWith('/mail/aliases')){
          if(account!=='mailbox-a') throw Error('Unscoped aliases');
          return replySkeleton('aliases',{aliases:['alias@example.test'],providerSenderName:'Gmail Default'});
        }
        if(route.endsWith('/mail/sender-name')||route.endsWith('/mail/sender-defaults')){
          if(account!=='mailbox-a'||init?.method!=='POST') throw Error('Unscoped sender preferences');
          const input=JSON.parse(init.body);
          const legacy=route.endsWith('/mail/sender-name');
          const changes=legacy?{senderName:input.name}:input;
          const current=JSON.parse(sessionStorage.getItem('speaker-fixture')||'{}');
          const saved={replyTo:'',aliases:['alias@example.test'],defaultNewSignature:true,defaultReplySignature:true,...current,...changes};
          const writes=JSON.parse(sessionStorage.getItem('speaker-writes')||'[]');
          sessionStorage.setItem('speaker-writes',JSON.stringify([...writes,{legacy,input}]));
          sessionStorage.setItem('speaker-fixture',JSON.stringify(saved));
          const {senderName,...defaults}=saved;
          return Promise.resolve(Response.json(legacy?{senderName}:
            (Object.hasOwn(input,'senderName')?{...defaults,senderName}:defaults)));
        }
        if(route.endsWith('/mail/signature')){
          const data=JSON.parse(init.body);
          if(account!=='mailbox-a' || init.method!=='POST') throw Error('Unscoped signature save');
          window.savedSignature=data.signatureHtml;
          return Promise.resolve(Response.json(data));
        }
        if(route.endsWith('/mail/connection-details')){
          if(account!=='mailbox-a') throw Error('Unscoped connection details');
          return replyDetails('grant',{state:'connected', checkedAt:'2026-12-14T04:30:00.000Z', createdAt:'2026-12-12T16:19:00Z', updatedAt:null, scopes:[
            'https://www.googleapis.com/auth/gmail.readonly',
            'https://www.googleapis.com/auth/calendar.readonly',
            'openid'
          ]});
        }
        if(route.endsWith('/mail/webhook-status')){
          if(account!=='mailbox-a') throw Error('Unscoped Webhook check');
          return replyDetails('webhook', window.webhookFixture ?? {state:'active', messageEvents:['message.created']});
        }
        if(route.endsWith('/mail/connection-test')){
          if(account!=='mailbox-a') throw Error('Unscoped connection test');
          window.mailConnectionTestCalls = (window.mailConnectionTestCalls || 0) + 1;
          return Promise.resolve(Response.json({state:'connected', readable:true, checkedAt:window.mailConnectionTestCalls===1?'2026-12-14T04:50:00.000Z':'2026-12-14T04:51:00.000Z'}));
        }
        if(route.endsWith('/mail/disconnect')){
          if(account!=='mailbox-a' || init.method!=='POST' || JSON.parse(init.body).confirmEmail!=='first@example.test')
            throw Error('Unscoped mailbox removal');
          window.disconnectCalls.push(account);
          sessionStorage.setItem('removed:'+account,'yes');
          return Promise.resolve(Response.json({disconnected:true}));
        }
        if(route.endsWith('/mail/star') && auditHistorySearch) {
          const payload = JSON.parse(init.body);
          if (account !== 'mailbox-a' || payload.thread !== 'a1' + '0'.repeat(62) || payload.starred !== true) throw Error('Unexpected star write');
          window.historyStarWrites++;
          return new Promise(resolve => { window.releaseHistoryStar = () => {
            window.historyStarred = true;
            resolve(Response.json({starred:true}));
          }; });
        }
        if(route.endsWith('/mail/inbox') && auditHistorySearch) {
          const term = url.searchParams.get('search') || '';
          const cursor = url.searchParams.get('cursor');
          const entry = { account, term, cursor, aborted: false };
          window.historySearchReads.push(entry);
          const signal = uri instanceof Request ? uri.signal : init?.signal;
          signal?.addEventListener('abort', () => { entry.aborted = true; }, { once: true });
          const row = (name, i) => ({
            id: (account === 'mailbox-a' ? 'a' : 'b') + (name === 'History result' ? '1' : '2') + i.toString(16).padStart(62,'0'),
            subject: name + ' ' + i, timestamp: 1800000000-i,
            unread: false, snippet: 'Latest representative message', starred: name === 'History result' && i === 0 && window.historyStarred,
            hasAttachments: false, participants: [], count: 1,
          });
          const response = (threads,nextCursor=null) => Response.json({threads,nextCursor,source:'archive'});
          if (term === 'slow' || term === 'mailbox-race') {
            return new Promise(resolve => historyReleases.set(term, () => resolve(response([row('Stale response', 0)]))));
          }
          if (term === 'error') return Response.json({error:'storage_error'}, {status:500});
          if (term === '历史' && account === 'mailbox-a') {
            return cursor === 'c'.repeat(64)
              ? response([row('History result',50)])
              : response(Array.from({length:50},(_,i)=>row('History result',i)), 'c'.repeat(64));
          }
          if (term === '历史' && account === 'mailbox-b') return response([row('Second mailbox result',0)]);
          if (term) return response([]);
          return response(Array.from({length:50},(_,i)=>row(account === 'mailbox-a' ? 'Recent unrelated' : 'Second mailbox recent',i)), 'd'.repeat(64));
        }
        if(route.endsWith('/mail/inbox') && auditPartialInbox && url.searchParams.get('view') === 'inbox') {
          const phase = window.partialInboxPhase ?? 'pending';
          window.partialInboxReads = (window.partialInboxReads || 0) + 1;
          // Current UI uses unified Inbox, not Important/Other classification.
          if (phase === 'pending') return Response.json({threads:[],nextCursor:null,source:'archive'});
          if (phase === 'error') return Response.json({error:'storage_error'},{status:500});
          const row = (id,subject) => ({
            id, subject, timestamp:1800000000, unread:true, snippet:'Partial sync fixture',
            starred:false, hasAttachments:false, participants:[], count:1
          });
          const threads = phase === 'empty' ? [] : [
            row('00000000-0000-4000-8000-000000000001','First synchronized fixture'),
            ...(phase === 'complete'
              ? [row('00000000-0000-4000-8000-000000000002','Second synchronized fixture')]
              : []),
          ];
          return Response.json({threads,nextCursor:null,source:'archive'});
        }
        if(route.endsWith('/mail/inbox')) return replySkeleton('inbox',{
          threads:auditSkeleton || auditNotifications ? [{
            id:'c'.repeat(64), subject:'Inbox fixture', timestamp:1800000000, unread:true,
            snippet:'Inbox preview', starred:false, hasAttachments:false,
            participants:[{name:'Fixture sender', email:'sender@example.test'}], count:1,
          }] : [],
          nextCursor:null,
        });
        if(route.endsWith('/mail/sidebar-counts')) {
          window.sidebarCountReads = (window.sidebarCountReads || 0) + 1;
          return Promise.resolve(Response.json({
            allCount:15, importantCount:0, trashUnreadCount:0,
            junkUnreadCount:Object.hasOwn(window,'mailboxJunkFixture') ? window.mailboxJunkFixture : 0,
          }));
        }
        if(route.endsWith('/mail/total-count')) return Promise.resolve(Response.json({totalCount:15}));
        if(route.endsWith('/mail/unread-count')) return Promise.resolve(Response.json({unreadCount:0}));
        if(route.endsWith('/mail/sync-status') || route.endsWith('/mail/sync-status-batch')) {
          const status = id => auditMailPreferences
            ? {enabled:false, state:'disabled', syncedCount:0, totalCount:null, lastCompletedAt:null}
            : {enabled:true, syncedCount:0, totalCount:null, lastCompletedAt:null, ...JSON.parse(sessionStorage.getItem(fixtureKey))[mailboxName(id)]};
          if(route.endsWith('-batch')) {
            const ids = url.searchParams.get('accounts').split(',');
            window.syncBatchReads.push(ids);
            return Response.json({items:ids.map(id=>({outcome:'ok',account:id,status:status(id)}))});
          }
          return Response.json(status(account));
        }
        if(route.endsWith('/mail/sync-retry')) {
          if(init?.method!=='POST') throw Error('Retry is not POST');
          window.retryCalls.push(account);
          const resumed={enabled:true, state:'syncing', syncedCount:83, totalCount:null,lastCompletedAt:null, dataRevision:'101',lastReceivedAt:'2026-12-14T04:30:11Z',processedHistoryId:'100'};
          changeSync(account,resumed);
          return Promise.resolve(Response.json(resumed));
        }
        if(route.endsWith('/mail/resync')) {
          if(init?.method!=='POST' || account!=='mailbox-a') throw Error('Unscoped resync');
          window.resyncCalls.push(account);
          const saved=JSON.parse(sessionStorage.getItem(fixtureKey))[account];
          const resumed={enabled:true,syncedCount:0,totalCount:null,lastCompletedAt:null,...saved,state:'bootstrapping',requested:true,dataRevision:'102',processedHistoryId:'101'};
          changeSync(account,resumed);
          return Promise.resolve(Response.json(resumed));
        }
        return native(uri,originalInit);
      };
    }`,
  });
  const check = async (expression, attempts = 100) => {
    for (let n = 0; n < attempts; n++) {
      if (await evaluate(expression).catch(() => false)) return;
      await wait(80);
    }
    throw Error('Not observed: ' + expression + ' on ' + (await evaluate('location.pathname')));
  };
  const row = (email) =>
    `[...document.querySelectorAll('[role=listitem]')].find(x=>x.textContent.includes(${JSON.stringify(email)}))`;
  const first = row('first@example.test');
  const second = row('second@example.test');
  const state = (box, value) => `!!${box}?.querySelector('[data-mail-sync-state=${value}]')`;
  const openSettings = () =>
    call('Page.navigate', { url: new URL('/app/settings/mail', previewOrigin).href });
  if (process.argv.includes('--history-search-only')) {
    await call('Page.navigate', { url: new URL('/app/mail', previewOrigin).href });
    const searchToggle = `document.querySelector('button[aria-label="搜索邮件"]')`;
    await check(`!!(${searchToggle}) || !!document.querySelector('input[aria-label="搜索邮件"]')`);
    await evaluate(`(${searchToggle})?.click()`);
    const input = `document.querySelector('input[aria-label="搜索邮件"]')`;
    await check(`!!(${input})`);
    const readsFor = term => `window.historySearchReads.filter(x => x.term === ${JSON.stringify(term)})`;
    const seen = value => `document.body.innerText.includes(${JSON.stringify(value)})`;
    const type = async (value) => {
      await evaluate(`document.querySelector('button[aria-label="搜索邮件"]')?.click()`);
      await check(`!!(${input})`);
      await evaluate(`(() => {
        const el = ${input};
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(value)});
        el.dispatchEvent(new Event('input',{bubbles:true}));
      })()`);
    };
    await check(seen('Recent unrelated 0'));
    await evaluate(`(${input}).dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))`);
    await type('历');
    await wait(400);
    assert.equal(await evaluate(`${readsFor('历')}.length`), 0);
    await type('历史');
    await evaluate(`(${input}).dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'历史'}))`);
    await check(seen('History result 0'));
    assert.equal(await evaluate(seen('Recent unrelated 0')), false);
    await check(`${readsFor('历史')}.some(x => !x.cursor && x.account === 'mailbox-a')`);
    const historyRow = `document.querySelector('[data-workspace-row="a1${'0'.repeat(62)}"]')`;
    const knownStar = `${historyRow}?.querySelector('[aria-label=已收藏]')`;
    const countBeforeStar = await evaluate(`${readsFor('历史')}.length`);
    await check(`!!${historyRow}?.querySelector('input[type=checkbox]')`);
    await evaluate(`${historyRow}.querySelector('input[type=checkbox]').click()`);
    const bulkAction = `[...document.querySelectorAll('[aria-label="批量邮件操作"] button')].find(x=>x.textContent.trim().startsWith('操作'))`;
    await check(`!!(${bulkAction})`);
    await evaluate(`(${bulkAction}).click()`);
    const star = `[...document.querySelectorAll('[aria-label="批量操作"] [role=menuitem]')].find(x=>x.textContent.trim()==='收藏')`;
    await check(`!!(${star})`);
    await evaluate(`(${star}).click()`);
    await check(`window.historyStarWrites === 1 && !!(${knownStar})`);
    await evaluate('releaseHistoryStar()');
    await check(`${readsFor('历史')}.length > ${countBeforeStar}`);
    await check(`!!(${knownStar})`);
    assert.equal(await evaluate(seen('Recent unrelated 0')),false);
    const loadMore = `[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='加载更多')`;
    await check(`!!(${loadMore})`);
    await evaluate(`(${loadMore}).click()`);
    await check(`${readsFor('历史')}.some(x => x.cursor === 'c'.repeat(64))`);
    // Scroll to the actual last row, virtualized lists render only the viewport.
    await evaluate(`(() => {const el=document.querySelector('.mx-message-list');el.scrollTop=el.scrollHeight;})()`);
    await check(seen('History result 50'));
    await type('slow');
    await check(`${readsFor('slow')}.length > 0`);
    await type('missing');
    await check(seen('已同步邮件中没有匹配项'));
    await check(`${readsFor('slow')}.some(x => x.aborted)`);
    await evaluate(`releaseHistorySearch('slow')`);
    await wait(300);
    assert.equal(await evaluate(seen('Stale response')),false);
    await type('历'.repeat(67)); // 201 UTF-8 bytes exceeds the API contract.
    await check(seen('搜索词太长，请缩短后重试'));
    assert.equal(await evaluate(`${readsFor('历'.repeat(67))}.length`),0);
    await type('error');
    await check(seen('未能读取邮件'));
    assert.equal(await evaluate(seen('已同步邮件中没有匹配项')),false);
    await type('mailbox-race');
    await check(`${readsFor('mailbox-race')}.length > 0`);
    await evaluate(`document.querySelector('button[aria-label^="邮箱账号："]').click()`);
    const secondMenu = `[...document.querySelectorAll('[role=menuitemradio]')].find(x=>x.textContent.includes('second@example.test'))`;
    await check(`!!(${secondMenu})`);
    await evaluate(`(${secondMenu}).click()`);
    await check(seen('Second mailbox recent 0'));
    await check(`${readsFor('mailbox-race')}.some(x => x.aborted)`);
    await evaluate(`releaseHistorySearch('mailbox-race')`);
    await type('历史');
    await check(seen('Second mailbox result 0'));
    assert.equal(await evaluate(seen('History result 0')),false);
    await type('');
    await check(seen('Second mailbox recent 0'));
    assert.equal(await evaluate(seen('Second mailbox result 0')),false);
    console.log('Verified historical search at real mail entry: IME gating, prior-page remote match, same-term pagination, stale response cancellation, optimistic star reconciliation, UTF-8 bound, server error, mailbox switch and clearing.');
    break regression;
  }
  if (process.argv.includes('--default-sender-menu-only')) {
    for (const width of [1440, 390]) {
      await call('Emulation.setDeviceMetricsOverride', {width, height:900, deviceScaleFactor:1, mobile:false});
      await openSettings();
      const trigger = `document.querySelector('button[aria-label^="默认发件账户："]')`;
      await check(`!!(${trigger}) && !(${trigger}).disabled`);
      await evaluate(`(${trigger}).click()`);
      await check("document.querySelector('[role=menu][aria-label=默认发件账户]')?.textContent.includes('first@example.test')");
      await wait(300);
      const measurements = await evaluate(`(() => {
        const menu = document.querySelector('[role=menu][aria-label=默认发件账户]');
        const bounds = menu.getBoundingClientRect();
        const rows = [...menu.querySelectorAll('[role=menuitemradio]')].filter(r=>r.textContent.includes('@'));
        return {left:bounds.left,right:bounds.right,width:bounds.width,viewport:innerWidth,rows:rows.map(row=>{
          const walker=document.createTreeWalker(row,NodeFilter.SHOW_TEXT); let node; while((node=walker.nextNode())&&!node.textContent.includes("@")){}; const range=document.createRange(); range.selectNodeContents(node);
          const text = range.getBoundingClientRect();
          const box = row.getBoundingClientRect();
          return {label:row.textContent,right:text.right,limit:box.right-parseFloat(getComputedStyle(row).paddingRight),scroll:row.scrollWidth,client:row.clientWidth}
        })};
      })()`);
      assert.equal(measurements.rows.length,2,JSON.stringify(measurements));
      assert.ok(measurements.left >= 0 && measurements.right <= measurements.viewport+1,JSON.stringify(measurements));
      assert.ok(measurements.rows.every(row=>row.right<=row.limit+1 && row.scroll<=row.client+1),JSON.stringify(measurements));
      await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
      await check("!document.querySelector('[role=menu][aria-label=默认发件账户][data-open]')");
    }
    console.log('Verified default sender dropdown: complete email labels and viewport-safe popup at desktop/mobile widths.');
    break regression;
  }
  if (process.argv.includes('--gmail-native-details-only')) {
    await openSettings();
    await check(state(first, 'running'));
    await evaluate("changeSync('mailbox-a',{state:'bootstrapping',syncedCount:2303,totalCount:9000,observedLatestHistoryId:'855060'})");
    await check(`${first}.querySelector('[role=status]')?.textContent.replace(/\\s/g,'').includes('同步中2,303/9,000封邮件')`);
    assert.equal(await evaluate(`${first}.querySelector('[role=progressbar]').getAttribute('aria-valuemax')`), '9000');
    assert.equal(await evaluate("document.body.textContent.includes('Outlook 或其他 IMAP')"), false);
    await evaluate("changeSync('mailbox-b',{state:'rate_limited',syncedCount:83,totalCount:null,error:'provider_limit'})");
    await check(`${second}.querySelector('[role=status]')?.textContent.includes('限流，自动重试')`);
    const choose = async (label) => {
      await evaluate(`${first}.querySelector('button').click()`);
      const item = `[...document.querySelectorAll('[role=menuitem]')].find(x=>x.textContent.trim()===${JSON.stringify(label)})`;
      await check(`!!(${item})`);
      await evaluate(item + '.click()');
    };
    await evaluate("window.webhookFixture={state:'verified',messageEvents:['messagesAdded','labelsAdded']}");
    await choose('连接详情');
    await check("document.querySelector('[role=dialog]')?.textContent.includes('推送已验证')");
    await check("document.querySelector('[role=dialog]')?.textContent.includes('Gmail Pub/Sub')");
    await check("document.querySelector('[role=dialog]')?.textContent.includes('Gmail 邮箱设置')");
    await check("document.querySelector('[role=dialog]')?.textContent.includes('2,303 / 9,000 封邮件')");
    await check("document.querySelector('[role=dialog]')?.textContent.includes('同步游标')");
    await check("document.querySelector('[role=dialog]')?.textContent.includes('Gmail 最新 855060')");
    assert.equal(await evaluate("document.querySelector('[role=dialog]').textContent.includes('联系人')"), false);
    await evaluate("[...document.querySelectorAll('[role=dialog] button')].find(x=>x.textContent==='测试连接').click()");
    await check("document.querySelector('[role=dialog]')?.textContent.includes('测试通过')");
    await evaluate("document.querySelector('[role=dialog] button[aria-label=关闭]').click()");
    await check("!document.querySelector('[role=dialog][data-open]')");
    await choose('账户设置');
    await check("document.querySelector('[role=dialog]')?.textContent.includes('Gmail 已验证的发件别名')");
    await check("document.querySelector('[role=dialog]')?.textContent.includes('alias@example.test')");
    console.log('Verified Gmail total progress, Gmail-native authorization and Pub/Sub status, and account settings.');
    break regression;
  }
  if (process.argv.includes('--mail-preferences-only')) {
    await openSettings();
    const blocker = `document.querySelector('[role=switch][aria-label="阻止邮件追踪"]')`;
    await check(state(first, 'disabled'));
    await check(`(${blocker})?.getAttribute('aria-checked') === 'true' && !(${blocker}).disabled`);
    assert.equal(await evaluate("document.body.innerText.includes('未能加载邮件设置')"), false);
    await evaluate(`(${blocker}).click()`);
    await check(`JSON.parse(sessionStorage.getItem('notification-fixture') || '{}').mailBlockTrackersEnabled === false`);
    await openSettings();
    await check(`(${blocker})?.getAttribute('aria-checked') === 'false' && !(${blocker}).disabled`);
    console.log('Verified mailbox preferences load, save, and reload with auto-sync disabled and a complete Rust response.');
    break regression;
  }
  if (process.argv.includes('--notification-claims-only')) {
    await call('Page.navigate', { url: new URL('/app/settings/notifications', previewOrigin).href });
    const waiting = surface => check(`window.waiters.size===1 && [...window.waiters.values()][0]==='${surface}'`);
    const threadId='ad047648-059b-4c92-8c39-e15fa4cc564a';
    const path='/app/mail?thread='+threadId;
    const activeCards = `[...document.querySelectorAll('[data-sonner-toast]:not([data-removed=true])')]`;
    const cards = `${activeCards}.filter(el=>el.querySelector('a[href="${path}"]'))`;
    const mail = {
      id:'d'.repeat(32), kind:'mail_new', workspaceScope:'local-preview', recipient:'local-preview:mail-sync@example.test',
      sourceAccountId:'a'.repeat(64), createdAt:new Date().toISOString(), previewRedacted:false,
      title:'林悦', senderEmail:'sender@example.test', subtitle:'打样确认', description:'请确认样品。',
      target:{type:'mail_thread',threadId}, path,
    };
    let count=0;
    const deliver = async (event, allow=true, surface='foreground') => {
      await waiting(surface);
      await evaluate(`window.offer(${JSON.stringify(event)}, ${allow})`);
      await check(`window.claims.length===${++count}`);
      await waiting(surface);
      await wait(80);
    };
    await check("document.querySelector('[aria-label=通知提示音]')?.getAttribute('aria-checked')==='true'");
    await waiting('foreground');
    assert.equal(await evaluate('window.prefsReads'),3,'the receiver should recover from a preferences outage without a reload');
    assert.equal(await evaluate("window.streams.filter(s=>!s.closed && String(s.url).includes('signalsOnly=true')).length"),1);
    await deliver(mail, false);
    assert.equal(await evaluate(cards+'.length'),0);
    assert.equal(await evaluate('window.playedSounds'),0);
    await deliver(mail);
    await check(cards+'.length===1');
    const text=await evaluate(cards+'[0].textContent');
    for(const part of [mail.title,mail.senderEmail,mail.subtitle,mail.description]) assert.ok(text.includes(part));
    await deliver(mail,false);
    assert.equal(await evaluate(cards+'.length'),1);
    assert.equal(await evaluate('window.playedSounds'),1);
    await deliver({...mail,id:'e'.repeat(32),mailNotice:'opened',title:'邮件有打开记录',description:'发给多位收件人'});
    await check(cards+".some(card=>card.textContent.includes('邮件有打开记录'))");
    assert.equal(await evaluate('window.playedSounds'),1);
    assert.deepEqual(await evaluate('window.notifications'),[]);
    await evaluate(`history.replaceState({}, '', '${path}')`);
    await deliver({...mail,id:'c'.repeat(32),title:'当前线程'});
    assert.equal(await evaluate(cards+".some(card=>card.textContent.includes('当前线程'))"),false);
    assert.equal(await evaluate('window.playedSounds'),1);
    await evaluate("history.replaceState({}, '', '/app/settings/notifications');window.simulateOutage=true");
    await evaluate("window.fakeForeground=false; window.dispatchEvent(new Event('blur'))");
    await check("window.outageSeen===true");
    await deliver({...mail,id:'f'.repeat(32)},true,'browser');
    await check('window.notifications.length===1');
    const background=await evaluate('window.notifications[0]');
    assert.ok(background.title.includes(mail.title) && background.title.includes(mail.senderEmail));
    assert.equal(background.body,mail.subtitle+'\n'+mail.description);
    await deliver({...mail,id:'a'.repeat(32),mailNotice:'opened'},true,'browser');
    assert.equal(await evaluate('window.claims.at(-1).accept'),false);
    await evaluate("window.fakeForeground=true; window.dispatchEvent(new Event('focus'))");
    await waiting('foreground');
    await evaluate("window.holdClaim=true");
    await deliver({...mail,id:'1'.repeat(32)});
    await evaluate("window.fakeForeground=false;window.dispatchEvent(new Event('blur'));window.holdClaim=false;window.resumeClaim()");
    await waiting('browser');
    await check("window.notifications.length===2");
    assert.equal(await evaluate('window.playedSounds'),1);
    await evaluate("window.rejectNative='throw'");
    await deliver({...mail,id:'2'.repeat(32),sourceAccountId:'2'.repeat(64)},true,'browser');
    await evaluate("window.rejectNative='error'");
    await deliver({...mail,id:'3'.repeat(32),sourceAccountId:'3'.repeat(64)},true,'browser');
    await evaluate("window.fakeForeground=true;window.dispatchEvent(new Event('focus'))");
    await waiting('foreground');
    await check(cards+".filter(el=>el.textContent.includes('收到新邮件')).length===2");
    assert.equal(await evaluate('window.playedSounds'),3);
    await deliver({...mail,id:'4'.repeat(32),sourceAccountId:'4'.repeat(64),title:'Retire preview'});
    await check(cards+".some(el=>el.textContent.includes('Retire preview'))");
    await evaluate("document.querySelector('[aria-label=通知内容预览]').click()");
    await check("document.querySelector('[aria-label=通知内容预览]').getAttribute('aria-checked')==='false'");
    await check("!document.body.textContent.includes('Retire preview') && !document.body.textContent.includes('sender@example.test')");
    await deliver({...mail,id:'b'.repeat(32),sourceAccountId:'b'.repeat(64),title:'Hidden sender',description:'Hidden body'});
    await check(cards+".some(card=>card.textContent.includes('收到新邮件'))");
    assert.equal(await evaluate(activeCards+".some(el=>el.textContent.includes('Hidden'))"),false);
    assert.equal(await evaluate('window.notifications.length'),2);
    await evaluate("window.dispatchEvent(new Event('pagehide'))");
    await check("window.waiters.size===0 && window.streams.every(s=>s.closed)");
    await evaluate("window.dispatchEvent(new Event('pageshow'))");
    await waiting('foreground');
    // Same-origin windows compete for the HTTP/1.1 connection pool. Simulate
    // five other app instances, retire the lock owner and observe takeover.
    await evaluate(`window.peers=Array.from({length:5},()=>{
      const frame=document.createElement('iframe');
      frame.hidden=true;
      frame.src=location.href;
      document.body.append(frame);
      return frame;
    });
    window.receivers=()=>peers.filter(f=>f.contentWindow?.waiters?.size===1);
    window.contenders=async()=> (await navigator.locks.query()).pending
      .filter(lock=>lock.name.startsWith('getrich:notification-wait:')).length;
    true`);
    await check('window.contenders().then(n=>n===4 && receivers().length===1)');
    await waiting('foreground');
    await evaluate('receivers()[0].remove()');
    await check('window.contenders().then(n=>n===3 && receivers().length===1)');
    await evaluate('window.peers.forEach(frame=>frame.remove())');
    await waiting('foreground');
    assert.deepEqual(await evaluate('window.previewReads'),[]);
    assert.deepEqual(await evaluate('window.notificationJsErrors'),[]);
    console.log('Verified claims, replay refusal, single sound, first open, focus changes, native failures, preview revocation, page resume and multi-tab takeover.');
    break regression;
  }
  if (process.argv.includes('--notifications-only')) {
    await call('Page.navigate', { url: new URL('/app/settings/notifications', previewOrigin).href });
    const toggle = async (label, enabled) => {
      const selector = JSON.stringify(`[role=switch][aria-label="${label}"]`);
      await check(`!!document.querySelector(${selector} + ':not([data-disabled])')`);
      await evaluate(`document.querySelector(${selector}).click()`);
      await check(`document.querySelector(${selector})?.getAttribute('aria-checked') === '${enabled}'`);
    };
    await toggle('桌面通知', true);
    assert.equal(await evaluate('window.permissionRequests'), 1);
    await check('window.previewReads.length >= 2');
    assert.equal(await evaluate('window.notifications.length'), 0); // No notices for the initial inbox.
    await toggle('通知内容预览', false);
    await toggle('通知提示音', true);
    await evaluate(`document.querySelector('button[aria-label^=邮件通知范围]').click()`);
    const mailbox = "[...document.querySelectorAll('[role=menuitemradio]')].find(node=>node.textContent.includes('first@example.test'))";
    await check(`!!(${mailbox})`);
    await evaluate(`(${mailbox}).click()`);
    await check(`JSON.parse(sessionStorage.getItem('notification-fixture')).mailNotificationScope === 'a'.repeat(64) && window.previewReads.length >= 3`);
    await evaluate("history.pushState({}, '', '/app'); window.dispatchEvent(new PopStateEvent('popstate'))");
    const poll = async (revision) => {
      const before = await evaluate('window.previewReads.length');
      await evaluate(`window.previewRevision=${revision}; document.dispatchEvent(new Event('visibilitychange'))`);
      await check(`window.previewReads.length > ${before}`);
      await evaluate('new Promise(resolve => setTimeout(resolve, 90))');
    };
    const scopeStart = await evaluate('window.previewReads.length');
    await poll(1);
    assert.ok((await evaluate(`window.previewReads.slice(${scopeStart})`)).every(id=>id==='mailbox-a'));
    assert.deepEqual(await evaluate('window.notifications'), []); // Foreground emits only the card.
    assert.equal(await evaluate('window.playedSounds'), 1);
    await poll(1);
    assert.equal(await evaluate('window.notifications.length'), 0);
    const mailPath = '/app/mail?thread=ad047648-059b-4c92-8c39-e15fa4cc564a';
    const cardLink = `document.querySelector('[data-sonner-toast]:not([data-removed=true]) a[href="${mailPath}"]')`;
    await check(`!!(${cardLink})`);
    const card = `(${cardLink}).closest('[role=status]')`;
    assert.equal(await evaluate(`[...(${card}).querySelectorAll('button')].some(b=>b.textContent.trim()==='查看')`), false);
    await wait(450); // Let the toast finish sliding to its click target.
    const {x, y} = await evaluate(`(() => {
      const r=(${card}).getBoundingClientRect();
      return {x:r.left+10,y:r.bottom-10};
    })()`);
    assert.equal(await evaluate(`document.elementFromPoint(${x},${y})?.closest('a')?.getAttribute('href')`), mailPath);
    await call('Input.dispatchMouseEvent', {type:'mousePressed',x,y,button:'left',clickCount:1});
    await call('Input.dispatchMouseEvent', {type:'mouseReleased',x,y,button:'left',clickCount:1});
    await check(`location.pathname+location.search === '${mailPath}'`);
    try {
      await check("document.body.textContent.includes('Notification thread fixture')");
    } catch (error) {
      console.error(await evaluate("({threadCalls:window.notificationThreadRequests, title:document.title, text:document.body.innerText.slice(0,600), errors:window.notificationJsErrors})"));
      throw error;
    }

    await evaluate("history.pushState({}, '', '/app/settings/notifications'); window.dispatchEvent(new PopStateEvent('popstate'))");
    await toggle('启用免打扰', true);
    await poll(2);
    assert.equal(await evaluate('window.notifications.length'), 0);
    assert.equal(await evaluate('window.playedSounds'), 1);
    await evaluate("history.pushState({}, '', '/app/mail'); window.dispatchEvent(new PopStateEvent('popstate'))");
    await check("!!document.querySelector('.mx-row.unread') && !document.querySelector('.mx-row-entry .mx-dot')");
    await evaluate("history.pushState({}, '', '/app/settings/notifications'); window.dispatchEvent(new PopStateEvent('popstate'))");
    await toggle('启用免打扰', false);
    await poll(2);
    assert.equal(await evaluate('window.notifications.length'), 0); // No replay of mail suppressed by quiet hours.
    // Each scenario below asserts a single-mail card, not the intentional
    // 3-second same-mailbox burst aggregation into an inbox summary.
    await wait(3100);
    await poll(3);
    assert.equal(await evaluate('window.notifications.length'), 0);
    assert.equal(await evaluate('window.playedSounds'), 2);
    await check(`!!(${cardLink})`);
    await evaluate(`(${card}).querySelector('[aria-label=关闭通知]').click()`);
    assert.equal(await evaluate('location.pathname'), '/app/settings/notifications');
    await evaluate("[...document.querySelectorAll('button')].find(button => button.textContent.trim() === '预览').click()");
    await check(`!!(${cardLink})`);
    assert.equal(await evaluate('window.notifications.length'), 0);
    await evaluate("[...document.querySelectorAll('button')].find(button => button.textContent.trim() === '试听').click()");
    assert.equal(await evaluate('window.playedSounds'), 4); // Preview and explicit sound test each play once.
    await check(`!!(${cardLink})`);
    await evaluate(`(${cardLink}).focus()`);
    await call('Input.dispatchKeyEvent', {type:'keyDown',key:'Enter',windowsVirtualKeyCode:13});
    await call('Input.dispatchKeyEvent', {type:'keyUp',key:'Enter',windowsVirtualKeyCode:13});
    await check(`location.pathname+location.search === '${mailPath}'`);
    await evaluate("history.pushState({}, '', '/app/settings/notifications'); window.dispatchEvent(new PopStateEvent('popstate'))");

    // A different browser tab/window is active; only one native alert is allowed.
    await evaluate("window.fakeForeground=false; window.dispatchEvent(new Event('blur'))");
    await poll(4);
    assert.deepEqual(await evaluate('window.notifications'), [{
      title:'收到新邮件', body:'您有一封新邮件。', tag:'getrich-mail:mailbox-a-message-4', silent:false,
    }]);
    await evaluate("window.fakeForeground=true; window.dispatchEvent(new Event('focus'))");
    await poll(4);
    await check(`!(${cardLink})`);
    assert.equal(await evaluate('window.notifications.length'),1);
    await toggle('通知内容预览', true);
    await wait(3100);
    const avatarBefore = await evaluate('window.notificationAvatarRequests');
    await evaluate('window.deferNotificationAvatar=true');
    await poll(5);
    await check(`!!(${cardLink}) && (${card}).textContent.includes('Fixture sender')`);
    assert.equal(await evaluate('window.notificationAvatarRequests'), avatarBefore, 'an uncached avatar must not delay a live notification');
    await evaluate('window.deferNotificationAvatar=false');
    await evaluate(`(${card}).querySelector('[aria-label=关闭通知]').click()`);
    await evaluate("[...document.querySelectorAll('button')].find(button => button.textContent.trim() === '发送测试通知').click()");
    await check("window.notifications.length === 2");
    assert.deepEqual(await evaluate('window.notifications.at(-1)'), {
      title:'Fixture sender  sender@example.test', body:'Fixture subject\nFixture snippet', tag:'facai-notification-test', renotify:true, silent:false,
    });
    await toggle('通知内容预览', false);
    await evaluate("window.fixturePushEnabled=true; window.dispatchEvent(new Event('workspace:mail-push-change'))");
    await check("!!window.streams.at(-1) && !window.streams.at(-1).closed");
    const pushFixture = {
      id:'eb442abaf70c4b1afb9959e0bde3c703', account:'a'.repeat(64), title:'Sensitive fixture',
      subtitle:'Subject', description:'Summary', path:mailPath, receipt:'d097d005-b3b3-4416-8eed-d1b27d1c683c',
    };
    // Separate the independently tested push burst from the preceding poll.
    await wait(3100);
    const soundsBeforePush = await evaluate('window.playedSounds');
    await evaluate(`window.streams.at(-1).offer(${JSON.stringify(pushFixture)})`);
    await check(`window.receipts.includes('${pushFixture.receipt}')`);
    assert.equal(await evaluate('window.playedSounds'), soundsBeforePush + 1);
    await check(`!!(${cardLink})`);
    assert.ok(!(await evaluate(`(${card}).textContent`)).includes('Sensitive fixture'));
    assert.equal(await evaluate('window.notifications.length'),2);
    // Changing delivery settings can already have replaced the original stream.
    // One blur/focus cycle must close the active stream and create exactly one successor.
    const streamCount = await evaluate('window.streams.length');
    assert.equal(await evaluate('window.streams.filter(s => !s.closed).length'), 1);
    await evaluate("window.fakeForeground=false; window.dispatchEvent(new Event('blur'))");
    await check('window.streams.at(-1).closed === true');
    assert.equal(await evaluate('window.streams.filter(s => !s.closed).length'), 0);
    await evaluate("window.fakeForeground=true; window.dispatchEvent(new Event('focus'))");
    await check(`window.streams.length === ${streamCount + 1} && !window.streams.at(-1).closed`);
    assert.equal(await evaluate('window.streams.filter(s => !s.closed).length'), 1);
    const nextReceipt = 'e03601c4-f25b-4419-bf02-0fb4e9800da3';
    await evaluate(`window.streams.at(-1).offer(${JSON.stringify({...pushFixture,receipt:nextReceipt})})`);
    await check(`window.receipts.includes('${nextReceipt}')`);
    assert.deepEqual(await evaluate('window.receipts'), [pushFixture.receipt, nextReceipt]);
    // A duplicate delivery can reuse the same toast ID while still ringing twice.
    assert.equal(await evaluate('window.playedSounds'), soundsBeforePush + 1);
    assert.equal(await evaluate(`document.querySelectorAll('[data-sonner-toast]:not([data-removed=true]) a[href="${mailPath}"]').length`),1);
    assert.equal(await evaluate('window.notifications.length'),2);

    await toggle('新邮件通知', false);
    await call('Page.reload');
    await check("document.querySelector('[role=switch][aria-label=新邮件通知]')?.getAttribute('aria-checked') === 'false'");
    assert.equal(await evaluate('window.previewReads.length'), 0);
    assert.equal(await evaluate("JSON.parse(sessionStorage.getItem('notification-fixture')).mailNotificationPreview"), false);
    assert.equal(await evaluate("JSON.parse(sessionStorage.getItem('notification-fixture')).browserNotificationsEnabled"), true);
    console.log('Verified notification permission, real inbox snapshots with fixtures, workspace-wide scope, privacy, sound, quiet hours, duplicate handling and persistence. Verified foreground card versus background system delivery, push channel focus/reconnect deduplication, latest-mail desktop test and thread navigation.');
    break regression;
  }
  const inboxSkeletonOnly = process.argv.includes('--inbox-skeleton-only');
  if (process.argv.includes('--skeleton-audit') || inboxSkeletonOnly) {
    if (!inboxSkeletonOnly) {
      await openSettings();
      await check("!!document.querySelector('[aria-label=正在恢复工作台会话] [data-slot=skeleton]')");
      assert.equal(await evaluate('location.pathname'), '/app/settings/mail');
      assert.equal(await evaluate("!!document.querySelector('input[type=password]')"), false);
      await evaluate("window.finishSkeleton('session')");
      await check(
        "document.querySelectorAll('[aria-label=正在读取已授权邮箱] [data-slot=skeleton]').length === 4",
      );
      const list = '[aria-label=正在读取已授权邮箱]';
      assert.equal(
        await evaluate(`!!document.querySelector(${JSON.stringify(list)}+' button')`),
        false,
      );
      await check(
        "document.querySelectorAll('section[aria-labelledby=mail-privacy] dd[aria-busy=true] [data-slot=skeleton]').length === 3",
      );
      await evaluate("window.finishSkeleton('preferences')");
      await check(
        "!!document.querySelector('button[aria-label=\"加载外链图片：自动加载\"]:not([disabled])')",
      );
      await evaluate("window.finishSkeleton('accounts')");
      await check(`!!${first}`);
      assert.equal(await evaluate(`!!document.querySelector(${JSON.stringify(list)})`), false);
      await evaluate(`${first}.querySelector('button').click()`);
      const settingsAction =
        "[...document.querySelectorAll('[role=menuitem]')].find(x=>x.textContent.trim()==='账户设置')";
      await check(`!!${settingsAction}`);
      await evaluate(settingsAction + '.click()');
      await check(`(() => {
        const titles = [...document.querySelectorAll('[role=dialog] [data-slot=frame-panel-title]')];
        const sender = titles.find(x=>x.textContent.trim()==='发件身份');
        const signature = titles.find(x=>x.textContent.trim()==='邮件签名');
        return sender && signature && sender.getBoundingClientRect().x === signature.getBoundingClientRect().x &&
          sender.closest('header').nextElementSibling?.textContent.includes('别名邮箱');
      })()`);
      const aliasLoading = '[role=dialog] [aria-label=正在读取别名邮箱] [data-slot=skeleton]';
      await check(`!!document.querySelector(${JSON.stringify(aliasLoading)})`);
      const dialogHeight = await evaluate("document.querySelector('[role=dialog]').scrollHeight");
      await evaluate("window.finishSkeleton('aliases')");
      await check(
        "document.querySelector('[role=dialog]')?.textContent.includes('alias@example.test')",
      );
      assert.equal(
        await evaluate("document.querySelector('[role=dialog]').scrollHeight"),
        dialogHeight,
      );
    }
    await call('Page.navigate', { url: `${previewOrigin.origin}/app/mail` });
    await check("!!document.querySelector('[aria-label=正在恢复工作台会话] [data-slot=skeleton]')");
    await evaluate("window.finishSkeleton('session')");

    await check(
      "!!document.querySelector('[aria-label=正在读取邮件侧栏] [data-slot=skeleton]') && !!document.querySelector('.mx-main [data-slot=skeleton]')",
    );
    await evaluate("window.finishSkeleton('accounts')");
    await check(
      "!!document.querySelector('[aria-label=邮件文件夹]') && !document.querySelector('[aria-label=正在读取邮件侧栏]')",
    );
    const loadingRows = '[aria-label=正在读取邮件列表]';
    const measureLoading = `(() => {
      const list = document.querySelector(${JSON.stringify(loadingRows + ' .mx-list-loading-rows')});
      if (!list?.firstElementChild) return null;
      const row = list.firstElementChild.getBoundingClientRect();
      const end = list.lastElementChild.getBoundingClientRect().bottom;
      const gap = parseFloat(getComputedStyle(list).rowGap);
      return {
        rows: list.childElementCount,
        space: list.getBoundingClientRect().bottom - end,
        step: row.height + gap,
        scrolls: list.closest('.workspace-split-scroll').scrollHeight > list.closest('.workspace-split-scroll').clientHeight + 1,
      };
    })()`;
    const verifyFill = async () => {
      await check(`(m => m && m.rows > 0 && m.space >= -1 && m.space < m.step && !m.scrolls)(${measureLoading})`);
      return (await evaluate(measureLoading)).rows;
    };
    const skeletonTop = `document.querySelector(${JSON.stringify(loadingRows)} + ' .mx-list-loading-row').getBoundingClientRect().top`;
    const firstRowTop = "document.querySelector('.mx-row-entry').getBoundingClientRect().top";
    const desktopRows = await verifyFill();
    const desktopBefore = await evaluate(skeletonTop);
    assert.ok(desktopRows > 4);
    await call('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 600, deviceScaleFactor: 1, mobile: false,
    });
    await check(`(m => m && m.rows < ${desktopRows})(${measureLoading})`);
    const shortRows = await verifyFill();
    await call('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 840, deviceScaleFactor: 1, mobile: false,
    });
    const mobileRows = await verifyFill();
    const before = await evaluate(skeletonTop);
    await evaluate("window.finishSkeleton('inbox')");
    await check(`!document.querySelector(${JSON.stringify(loadingRows)}) && !!document.querySelector('.mx-row')`);
    const after = await evaluate(firstRowTop);
    assert.ok(Math.abs(after - before) <= 1, `First row moved by ${after - before}px`);
    await call('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    await check('innerWidth === 1440');
    const desktopAfter = await evaluate(firstRowTop);
    assert.ok(Math.abs(desktopAfter - desktopBefore) <= 1, `Desktop first row moved by ${desktopAfter - desktopBefore}px`);
    console.log(`First row shift on load: desktop ${desktopAfter - desktopBefore}px, mobile ${after - before}px.`);
    console.log(`Mail list skeleton fills without scrolling: desktop ${desktopRows}, short ${shortRows}, mobile ${mobileRows} rows.`);

    console.log(
      inboxSkeletonOnly ? 'Verified delayed session and inbox skeleton (fixture only).' :
        'Verified real-mode skeletons: delayed session, mailbox list, preferences and alias value (fixture only).',
    );
    break regression;
  }
  if (process.argv.includes('--sidebar-width-only')) {
    const sidebarWidth = "Math.round(document.querySelector('.workspace-split-sidebar')?.getBoundingClientRect().width)";
    for (const route of ['mail', 'chat', 'settings', 'contacts', 'tasks']) {
      await call('Page.navigate', { url: new URL('/app/' + route, previewOrigin).href });
      await check("!!document.querySelector('.workspace-split-sidebar')");
      assert.equal(await evaluate(sidebarWidth), route === 'mail' ? 256 : 312, route + ': shared sidebar width');
      const getHandle = () => evaluate(`(() => {
        const rect = document.querySelector('.workspace-split-handle').getBoundingClientRect();
        return {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2};
      })()`);
      const drag = async (delta) => {
        const handle = await getHandle();
        const startX = handle.x, endX = startX + delta;
        await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: startX, y: handle.y });
        await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: startX, y: handle.y, button: 'left', clickCount: 1 });
        await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: endX, y: handle.y, button: 'left', buttons: 1 });
        await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: endX, y: handle.y, button: 'left', clickCount: 1 });
      };
      await drag(200);
      await check(`${sidebarWidth} === 360`);
      const accountGeometry = () => evaluate(`(() => {
        const card=document.querySelector('.mx-account');
        const button=card?.querySelector('.mx-account-trigger');
        if (!button) return null;
        const caret=button.querySelector('svg:last-child');
        const email=button.querySelector('strong');
        const connect=card.querySelector('.mx-connect');
        const text=connect.lastElementChild.getBoundingClientRect();
        const plus=connect.querySelector('svg').getBoundingClientRect();
        return {gap:Math.round(card.getBoundingClientRect().right-caret.getBoundingClientRect().right),caretWidth:caret.getBoundingClientRect().width,
          emailWidth:email.clientWidth,ellipsis:getComputedStyle(email).textOverflow,overflow:card.scrollWidth-card.clientWidth,
          font:getComputedStyle(connect).fontSize,align:Math.abs((plus.top+plus.bottom-text.top-text.bottom)/2)};
      })()`);
      const wideAccount = route === 'mail' ? await accountGeometry() : null;
      if (route === 'mail') {
        const header=await evaluate(`(() => {
          const left=document.querySelector('.mx-nav-header');
          const right=document.querySelector('.mx-main > .mx-toolbar');
          const a=left.getBoundingClientRect(),b=right.getBoundingClientRect();
          const l=left.querySelector('h2').getBoundingClientRect(),r=right.querySelector('h1').getBoundingClientRect();
          const search=right.querySelector('button[aria-label="搜索邮件"]')??right.querySelector('.mx-search input');
          const writeBtn=document.querySelector('.mx-nav .mx-write');
          const refresh=right.querySelector('button[aria-label^="刷新"]');
          return {top:Math.abs(a.top-b.top),height:Math.abs(a.height-b.height),center:Math.abs((l.top+l.bottom-r.top-r.bottom)/2),
            separators:getComputedStyle(left).borderBottomWidth==='1px'&&getComputedStyle(right).borderBottomWidth==='1px',
            compact:a.height===40&&search?.getBoundingClientRect().height===28&&writeBtn?.getBoundingClientRect().height===36,
            searchRight:!!search && !document.querySelector('.mx-nav .mx-search') && (!refresh || search.getBoundingClientRect().left>=refresh.getBoundingClientRect().right)};
        })()`);
        assert.ok(header.top<=1&&header.height<=1&&header.center<=1&&header.separators&&header.searchRight&&header.compact,JSON.stringify(header));
      }
      await drag(-200);
      await check(`${sidebarWidth} === 224`);
      if (route === 'mail') {
        const narrowAccount=await accountGeometry();
        assert.equal(narrowAccount.gap,wideAccount.gap,'Caret inset is stable');
        assert.equal(narrowAccount.caretWidth,wideAccount.caretWidth,'Caret does not shrink');
        assert.ok(narrowAccount.emailWidth < wideAccount.emailWidth && narrowAccount.ellipsis==='ellipsis' && narrowAccount.overflow<=1,JSON.stringify({wideAccount,narrowAccount}));
        assert.equal(narrowAccount.font,'12px');
        assert.ok(narrowAccount.align<=1, 'Account connect icon and text are centered');
        const triggerPoint=await evaluate(`(() => {
          const r=document.querySelector('.mx-account-trigger').getBoundingClientRect();
          return {x:r.left+r.width/2,y:r.top+r.height/2};
        })()`);
        const resting=await evaluate("getComputedStyle(document.querySelector('.mx-account-trigger')).backgroundColor");
        await call('Input.dispatchMouseEvent',{type:'mouseMoved',...triggerPoint});
        await check(`getComputedStyle(document.querySelector('.mx-account-trigger')).backgroundColor !== ${JSON.stringify(resting)}`);
      }
      await drag(88);
      await check(`${sidebarWidth} === 312`);
      await check(`localStorage.getItem('getrich.workspace.sidebar.width') === '312'`);
      await evaluate('window.__sidebarRefreshMarker = true');
      await call('Page.reload');
      await check(`!window.__sidebarRefreshMarker && ${sidebarWidth} === 312`);
      await call('Emulation.setDeviceMetricsOverride', {width:390,height:844,deviceScaleFactor:1,mobile:false});
      await check('innerWidth===390');
      await wait(100);
      assert.equal(await evaluate(`localStorage.getItem('getrich.workspace.sidebar.width')`),'312',route+': narrow viewport must not overwrite saved width');
      await call('Emulation.setDeviceMetricsOverride', {width:1440,height:900,deviceScaleFactor:1,mobile:false});
      await check('innerWidth===1440');
      await evaluate('window.__sidebarRefreshMarker = true');
      await call('Page.reload');
      await check(`!window.__sidebarRefreshMarker && ${sidebarWidth} === 312`);
    }
    console.log('Verified 256px default, 224–360px drag limits and global width shared across Mail, Chat, Settings, Contacts and Tasks, including account caret inset and connect alignment.');
    break regression;
  }
  if (process.argv.includes('--partial-classified-only')) {
    await call('Page.navigate', { url: new URL('/app/mail?tab=important', previewOrigin).href });
    await check("window.partialInboxReads > 0 && document.querySelector('.mx-heading [role=status]')?.textContent.includes('同步中')", 240).catch(async (error) => {
      const detail = await evaluate('({ url: location.href, reads: window.partialInboxReads, text: document.body.innerText.slice(0,800) })');
      throw Error(error.message + '\n' + JSON.stringify({ ...detail, runtimeErrors }));
    });
    assert.equal(await evaluate("[...document.querySelectorAll('button.mx-folder')].some(button=>/^(重要|其他)$/.test(button.textContent.trim()))"), false);
    const header = "document.querySelector('.mx-heading')";
    const refresh = `${header}.querySelector('button[aria-label^=刷新]')`;
    assert.equal(await evaluate(`${header}.querySelectorAll('[data-slot=spinner]').length`), 1);
    assert.equal(await evaluate(`Boolean(${refresh})`), false);
    assert.equal(await evaluate(`getComputedStyle(${header}.querySelector('[data-slot=spinner]')).color === getComputedStyle(${header}.querySelector('[role=status]')).color`), true);
    await evaluate(`void (window.originalMailHeader = ${header})`);
    assert.equal(await evaluate("document.body.innerText.includes('未能读取邮件')"), false);
    await evaluate("window.partialInboxPhase='empty'; changeSync('mailbox-a',{state:'running',syncedCount:7,totalCount:10})");
    await check("window.partialInboxReads > 1");
    assert.equal(await evaluate("document.body.innerText.includes('此视图没有邮件')"), false);
    await evaluate("window.partialInboxPhase='partial'; changeSync('mailbox-a',{state:'running',syncedCount:8,totalCount:10,dataRevision:'8'})");
    await check("document.body.innerText.includes('First synchronized fixture')");
    assert.equal(await evaluate("document.querySelector('.mx-heading [role=status]').textContent.includes('同步中')"), true);
    await evaluate("window.partialInboxPhase='complete'; changeSync('mailbox-a',{state:'complete',syncedCount:10,totalCount:10,dataRevision:'10',lastCompletedAt:new Date().toISOString()})");
    await check("document.body.innerText.includes('Second synchronized fixture') && !document.querySelector('.mx-heading [role=status]')?.textContent.includes('同步中')");
    await check(`Boolean(${refresh}) && ${header}.querySelectorAll('[data-slot=spinner]').length === 0`);
    assert.equal(await evaluate(`window.originalMailHeader === ${header}`), true);
    assert.equal(await evaluate(`${refresh}.classList.contains('text-muted-foreground')`), true);
    await evaluate(`window.partialInboxPhase='error'; document.querySelector('.mx-heading button[aria-label^=刷新]').click()`);
    await check("document.body.innerText.includes('未能读取邮件')");
    assert.equal(await evaluate("document.body.innerText.includes('First synchronized fixture')"), true);
    console.log('Verified incremental unified Inbox, sync status, retained rows, and real errors (legacy Important/Other UI retired).');
    break regression;
  }
  if (process.argv.includes('--mail-count-only')) {
    await call('Page.addScriptToEvaluateOnNewDocument', { source: 'window.mailboxJunkFixture = null' });
    await call('Page.navigate', { url: new URL('/app/mail', previewOrigin).href });
    const junkMail = "[...document.querySelectorAll('button.mx-folder')].find(button=>button.textContent.trim().startsWith('垃圾邮件'))";
    await check(`!!(${junkMail}) && window.sidebarCountReads > 0`);
    assert.equal(await evaluate(`(${junkMail}).querySelector('.workspace-nav-count')`), null);
    await evaluate(`window.mailboxJunkFixture = 7;
      changeSync('mailbox-a',{state:'complete',syncedCount:970,totalCount:null,lastCompletedAt:'2026-12-16T02:50:00Z'});`);
    await check(`(${junkMail}).querySelector('.workspace-nav-count')?.textContent.trim() === '7'`);
    const folderBadge = () => evaluate(`(() => {
        const element = (${junkMail}).querySelector('.workspace-nav-count');
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return {slot:element.dataset.slot, variant:element.dataset.badgeVariant,border:style.borderTopWidth,
          color:style.borderTopColor,background:style.backgroundColor,height:rect.height,width:rect.width,
          weight:style.fontWeight};
      })()`);
    const inboxFolder = `document.querySelector('button.mx-folder[data-workspace-row=收件箱]')`;
    for (const dark of [false, true]) {
      await evaluate(`document.documentElement.classList.toggle('dark', ${dark})`);
      const badge = await folderBadge();
      assert.equal(badge.slot,'badge');
      assert.equal(badge.variant,'outline');
      assert.equal(badge.border,'1px');
      assert.equal(badge.background,'rgba(0, 0, 0, 0)');
      assert.equal(badge.weight,'400');
      assert.ok(badge.height >= 16 && badge.height <= 20 && badge.width >= badge.height - 1,JSON.stringify(badge));
      await evaluate(`(${junkMail}).click()`);
      await check(`(${junkMail}).getAttribute('aria-current') === 'page'`);
      const active = await folderBadge();
      assert.notEqual(active.color,badge.color,'Active badge must have a distinct outline');
      assert.deepEqual({...active,color:badge.color},badge,'Only the outline color may change');
      await evaluate(`(${inboxFolder}).click()`);
      await check(`(${inboxFolder}).getAttribute('aria-current') === 'page'`);
      assert.deepEqual(await folderBadge(),badge,'Inactive badge must regain its original appearance');
      console.log(JSON.stringify({dark,...badge,activeColor:active.color}));
    }
    await evaluate(`window.mailboxJunkFixture = 298; changeSync('mailbox-a',{state:'complete',syncedCount:971,totalCount:null,dataRevision:'971',lastCompletedAt:'2026-12-16T02:51:00Z'});`);
    await check(`(${junkMail}).querySelector('.workspace-nav-count')?.textContent.trim() === '298'`);
    assert.ok(await evaluate(`(${junkMail}).querySelector('.workspace-nav-count').getBoundingClientRect().width > 18`));
    console.log('Verified sidebar hides unknown unread count and refreshes when initial mail sync completes.');
    break regression;
  }
  await openSettings();
  await check(state(first, 'running'));
  await check(state(second, 'running'));
  assert.ok(await evaluate("syncBatchReads.some(ids=>ids.includes('a'.repeat(64))&&ids.includes('b'.repeat(64)))"), 'Two independent mailboxes must share the same status batch');
  const dashboard = 'a[href="https://console.cloud.google.com/"]';
  assert.equal(await evaluate(`!!document.querySelector(${JSON.stringify(dashboard)})`), false);
  await evaluate("sessionStorage.setItem('mail-admin-fixture','yes')");
  await openSettings();
  await check(`(() => {
    const link = document.querySelector(${JSON.stringify(dashboard)});
    const header = link?.closest('header');
    const heading = header?.querySelector('h2');
    const text = link?.querySelector('span');
    const icon = link?.querySelector('svg');
    if (!text || !icon) return false;
    const t = text.getBoundingClientRect();
    const i = icon.getBoundingClientRect();
    return Math.abs(t.y + t.height / 2 - i.y - i.height / 2) < 1 &&
      i.width === 12 && getComputedStyle(icon).color !== getComputedStyle(text).color &&
      heading?.textContent === '邮箱账号' &&
      link.textContent.trim() === 'Google Cloud 控制台' && link.target === '_blank' &&
      link.relList.contains('noopener') && link.relList.contains('noreferrer') &&
      heading.getBoundingClientRect().right <= link.getBoundingClientRect().left;
  })()`);

  if (process.argv.includes('--dashboard-only')) {
    await call('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await openSettings();
    await check(`!!document.querySelector(${JSON.stringify(dashboard)})`);
    await check(`(() => {
      const link = document.querySelector(${JSON.stringify(dashboard)});
      const bounds = link?.getBoundingClientRect();
      return bounds?.width > 0 && bounds.right <= innerWidth;
    })()`);
    console.log(
      'Verified Gmail shortcut: admin only, on the account heading, safely opens in a new window, fits narrow layout.',
    );
    break regression;
  }

  await check(state(first, 'running'));
  await check(state(second, 'running'));
  const accountRowLayout = await evaluate(`(() => {
      const row = ${first};
      const content = row.querySelector('[data-slot=item-content]').getBoundingClientRect();
      const status = row.querySelector('[data-slot=account-row-status]').getBoundingClientRect();
      const actions = row.querySelector('[data-slot=item-actions]').getBoundingClientRect();
      return {
        contentRight: content.right, statusLeft: status.left, statusRight: status.right,
        actionsLeft: actions.left, centerDelta: (status.top + status.bottom - actions.top - actions.bottom) / 2,
      };
    })()`);
  assert.ok(
    accountRowLayout.contentRight <= accountRowLayout.statusLeft &&
      accountRowLayout.statusRight <= accountRowLayout.actionsLeft &&
      Math.abs(accountRowLayout.centerDelta) < 1,
    JSON.stringify(accountRowLayout),
  );
  await check(`!!${first}.querySelector('[data-slot=spinner]')`);
  if (process.argv.includes('--sync-status-only')) {
    await check(`${first}.querySelector('[role=status]')?.textContent.includes('6 / 10 封')`);
    assert.equal(await evaluate(`${first}.querySelector('[role=progressbar]').getAttribute('aria-valuenow')`), '6');
    assert.equal(await evaluate(`${first}.querySelector('[role=progressbar]').getAttribute('aria-valuemax')`), '10');
    await check(`${second}.querySelector('[role=status]')?.textContent.includes('83 封邮件')`);
    assert.equal(await evaluate(`${second}.querySelector('[role=progressbar]').getAttribute('aria-valuenow')`), null);
    assert.equal(await evaluate(`getComputedStyle(${first}.querySelector('[data-slot=progress-indicator]')).backgroundImage.startsWith('linear-gradient')`), true);
    await evaluate(
      `changeSync('mailbox-a',{state:'retrying',syncedCount:6,totalCount:null,lastSyncedAt:'2026-12-14T04:56:00Z'})`,
    );
    await check(state(first, 'retrying'));
    assert.equal(
      await evaluate(`${first}.querySelector('time')?.dateTime`),
      '2026-12-14T04:56:00.000Z',
    );
    assert.equal(await evaluate(`!!${first}.querySelector('[data-slot=spinner]')`), false);
    await evaluate(
      `changeSync('mailbox-a',{state:'complete',syncedCount:10,totalCount:10,lastSyncedAt:'2026-12-14T04:57:00Z'})`,
    );
    await check(state(first, 'complete'));
    assert.equal(await evaluate(`!!${first}.querySelector('[role=progressbar]')`), false);
    assert.equal(
      await evaluate(`${first}.querySelector('time')?.dateTime`),
      '2026-12-14T04:57:00.000Z',
    );
    assert.match(
      await evaluate(`${first}.querySelector('[role=status]').textContent.trim()`),
      /^上次同步：.+$/,
    );
    // Two genuinely independent timestamps, including second-level precision.
    await evaluate(`changeSync('mailbox-a',{state:'idle',syncedCount:10,lastSyncedAt:'2026-12-14T04:57:29Z',lastReceivedAt:'2026-12-14T04:56:03Z'})`);
    await evaluate(`changeSync('mailbox-b',{state:'idle',syncedCount:83,lastSyncedAt:'2026-12-14T04:57:39Z',lastReceivedAt:'2026-12-14T04:30:11Z'})`);
    await openSettings();
    await check(`${first}.querySelector('time')?.dateTime==='2026-12-14T04:57:29.000Z' && ${second}.querySelector('time')?.dateTime==='2026-12-14T04:57:39.000Z'`);
    assert.match(await evaluate(`${first}.querySelector('time').textContent`), /:\d{2}:29/);
    assert.match(await evaluate(`${second}.querySelector('time').textContent`), /:\d{2}:39/);
    await evaluate(`${first}.querySelector('button').click()`);
    await evaluate(`[...document.querySelectorAll('[role=menuitem]')].find(x=>x.textContent.trim()==='连接详情').click()`);
    await check(`[...document.querySelectorAll('[role=dialog] dt')].some(x=>x.textContent==='最近同步成功' && x.nextElementSibling.querySelector('time')?.dateTime==='2026-12-14T04:57:29.000Z')`);
    await check(`[...document.querySelectorAll('[role=dialog] dt')].some(x=>x.textContent==='最新收件（已同步）' && x.nextElementSibling.querySelector('time')?.dateTime==='2026-12-14T04:56:03.000Z')`);
    // A successful empty check advances only the check's label.
    await evaluate(`changeSync('mailbox-a',{state:'idle',syncedCount:10,lastSyncedAt:'2026-12-14T04:58:29Z',lastReceivedAt:'2026-12-14T04:56:03Z'})`);
    await check(`[...document.querySelectorAll('[role=dialog] dt')].some(x=>x.textContent==='最近同步成功' && x.nextElementSibling.querySelector('time')?.dateTime==='2026-12-14T04:58:29.000Z')`);
    await check(`[...document.querySelectorAll('[role=dialog] dt')].some(x=>x.textContent==='最新收件（已同步）' && x.nextElementSibling.querySelector('time')?.dateTime==='2026-12-14T04:56:03.000Z')`);
    await evaluate(`document.querySelector('[role=dialog] button[aria-label="关闭"]').click()`);
    await check(`!document.querySelector('[role=dialog]')`);
    await evaluate(`${first}.querySelector('button').click()`);
    await evaluate(`[...document.querySelectorAll('[role=menuitem]')].find(x=>x.textContent.trim()==='重新同步').click()`);
    await check(`window.resyncCalls.includes('mailbox-a')`);
    await check(`[...document.querySelectorAll('[data-sonner-toast]')].some(x=>x.textContent.includes('已开始重新同步'))`);
    await evaluate(
      `changeSync('mailbox-b',{state:'failed',syncedCount:3,finishedAt:'2026-12-14T04:58:00Z'})`,
    );
    await check(`!!${second}.querySelector('button[aria-label^=重试同步]')`);
    await evaluate(
      `changeSync('mailbox-a',{enabled:false,state:'disabled',lastSyncedAt:'2026-12-14T04:57:00Z'})`,
    );
    await openSettings();
    await check(`${state(first, 'disabled')} && ${first}.querySelector('[role=status]')?.textContent.includes('自动同步已关闭')`);
    assert.equal(await evaluate(`${first}.querySelector('time')?.dateTime`), '2026-12-14T04:57:00.000Z');
    assert.equal(await evaluate(`!!${first}.querySelector('[role=progressbar]')`), false);
    console.log(
      'Verified mailbox progress: known and unknown totals, last successful time, retry, and visible disabled state.',
    );
    break regression;
  }
  assert.equal(await evaluate(`${first}.querySelectorAll('button').length`), 1);
  const chooseMailboxAction = async (label) => {
    await evaluate(`${first}.querySelector('button').click()`);
    const item = `[...document.querySelectorAll('[role=menuitem]')].find(x=>x.textContent.trim()===${JSON.stringify(label)})`;
    await check(`!!${item}`);
    await evaluate(item + '.click()');
  };
  const closeDialog = async () => {
    await evaluate("document.querySelector('[role=dialog] button[aria-label=关闭]').click()");
    await check("!document.querySelector('[role=dialog][data-open]')");
  };
  if (process.argv.includes('--sender-settings-only')) {
    const dialog = '[role=dialog][data-open]';
    await chooseMailboxAction('账户设置');
    const fill = async (id, value) => {
      await check(`!!document.querySelector('${dialog} ${id}')`);
      await evaluate(
        `(() => { const field=document.querySelector('${dialog} ${id}'); field.focus(); field.select(); })()`,
      );
      await call('Input.insertText', { text: value });
    };
    await fill('#mailbox-account-sender-name', 'QA Display Name');
    await fill('#mailbox-account-reply-to', 'reply-qa@example.test');
    await evaluate(`document.querySelector('${dialog} button[type=submit]').click()`);
    await check(`!document.querySelector('${dialog}')`);
    const saved = await evaluate("JSON.parse(sessionStorage.getItem('speaker-fixture'))");
    assert.equal(saved.senderName, 'QA Display Name');
    assert.equal(saved.replyTo, 'reply-qa@example.test');
    assert.deepEqual(saved.aliases, ['alias@example.test']);
    assert.deepEqual(await evaluate("JSON.parse(sessionStorage.getItem('speaker-writes'))"), [{
      legacy: false,
      input: {senderName:'QA Display Name',replyTo:'reply-qa@example.test'},
    }]);
    await openSettings();
    await check(state(first, 'running'));
    await chooseMailboxAction('账户设置');
    assert.equal(
      await evaluate("document.querySelector('#mailbox-account-sender-name').value"),
      'QA Display Name',
    );
    assert.equal(
      await evaluate("document.querySelector('#mailbox-account-reply-to').value"),
      'reply-qa@example.test',
    );
    await evaluate(`document.querySelector('${dialog} button[type=submit]').click()`);
    await check(`!document.querySelector('${dialog}')`);
    assert.equal(await evaluate("JSON.parse(sessionStorage.getItem('speaker-writes')).length"), 1);
    console.log(
      'Verified sender name and Reply-To from account settings through mailbox-scoped save and reload (fixture).',
    );
    break regression;
  }
  if (process.argv.includes('--connection-layout-only')) {
    const points = [];
    const measure = () =>
      evaluate(`(() => {
      const dialog = document.querySelector('[role=dialog][data-open]');
      const info = dialog.querySelector('dl');
      const status = dialog.querySelector('[aria-label=服务状态]');
      const footer = dialog.querySelector('[data-slot=dialog-footer]');
      return [dialog.offsetWidth, dialog.offsetHeight, dialog.scrollHeight, info.offsetHeight, status.offsetHeight, footer.offsetTop];
    })()`);
    for (const width of [1440, 390]) {
      if (width === 390) {
        await evaluate("sessionStorage.removeItem('sync-fixtures')");
        await call('Emulation.setDeviceMetricsOverride', {
          width,
          height: 844,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await openSettings();
        await check(state(first, 'running'));
      }
      points.length = 0;
      if (width === 390) {
        await evaluate("window.webhookFixture = {state:'receiver_enabled', messageEvents:[]}");
      }
      await chooseMailboxAction('连接详情');
      await check('window.hasPendingDetails()');
      await check("!!document.querySelector('[role=dialog] dl [data-slot=skeleton]')");
      points.push(await measure());
      await evaluate("window.finishDetails('grant')");
      await check("document.querySelector('[role=dialog]')?.textContent.includes('授权有效')");
      points.push(await measure());
      await evaluate(
        `changeSync('mailbox-a',{state:'complete',syncedCount:10,totalCount:10,lastCompletedAt:'2026-12-13T21:08:00Z',lastSyncedAt:'2026-12-13T21:08:43Z',lastReceivedAt:'2025-12-13T21:07:35Z'})`,
      );
      await check("document.querySelector('[role=dialog]')?.textContent.includes('10 / 10 封')");
      assert.equal(await evaluate(`(() => {
        const labels = [...document.querySelectorAll('[role=dialog] dt')].filter(x=>['最近同步成功','最新收件（已同步）'].includes(x.textContent));
        return labels.length===2 && labels.every(label=>{
          const time=label.nextElementSibling.querySelector('time');
          if (!time) return false;
          const left=label.getBoundingClientRect(), right=time.getBoundingClientRect(), panel=label.parentElement.getBoundingClientRect();
          return left.right <= right.left+1 && right.right <= panel.right+1;
        });
      })()`), true, 'Precise timestamps must not overlap the label or overflow the dialog');
      points.push(await measure());
      await evaluate("window.finishDetails('webhook')");
      const statusText = width === 390 ? '接收已启用' : 'Gmail 监听已注册';
      await check(`document.querySelector('[role=dialog]')?.textContent.includes(${JSON.stringify(statusText)})`);
      assert.equal(await evaluate(`(() => {
        const row = document.querySelector('[role=dialog] [aria-label=服务状态]').lastElementChild;
        const [icon, label, status, note] = row.children;
        const center = (el) => {
          const box = el.getBoundingClientRect();
          return box.top + box.height / 2;
        };
        return Math.abs(center(icon) - center(label)) < 1 &&
          Math.abs(center(status) - center(label)) < 1 &&
          (${width === 390}
            ? note.getAttribute('aria-hidden') === 'true' && note.textContent.trim() === '' && !note.title
            : note.textContent.includes('新邮件'));
      })()`), true, 'Webhook icon, label, and status align independently of the note');
      points.push(await measure());
      await check("!document.querySelector('[role=dialog] dl [data-slot=skeleton]')");
      console.log(
        'Connection dialog [width, height, scroll height, info height, status height, footer top]',
        points,
      );
      for (const point of points) assert.deepEqual(point, points[0]);
    }
    break regression;
  }
  const dialogStyle = `(() => {
    const dialog = document.querySelector('[role=dialog][data-open]');
    const header = getComputedStyle(dialog.querySelector('[data-slot=dialog-header]'));
    const title = getComputedStyle(dialog.querySelector('[data-slot=dialog-title]'));
    return {
      backgroundImage: header.backgroundImage, backgroundColor: header.backgroundColor,
      fontSize: title.fontSize, fontWeight: title.fontWeight,
      padding: header.padding, width: dialog.offsetWidth,
    };
  })()`;
  const centeredTitle = `(() => {
    const header = document.querySelector('[role=dialog][data-open] [data-slot=dialog-header]');
    const range = document.createRange();
    range.selectNodeContents(header.querySelector('[data-slot=dialog-title]'));
    const text = range.getBoundingClientRect();
    const bar = header.getBoundingClientRect();
    const dialog = header.closest('[role=dialog]');
    const buttons = dialog.querySelectorAll('[data-dialog-corner-close]');
    const close = buttons[0].getBoundingClientRect();
    const closeIcon = buttons[0].querySelector('svg').getBoundingClientRect();
    const panel = dialog.getBoundingClientRect();
    const style = getComputedStyle(header);
    const title = getComputedStyle(header.querySelector('[data-slot=dialog-title]'));
    return buttons.length === 1 &&
      Math.abs(panel.left - bar.left) < 1 && Math.abs(panel.right - bar.right) < 1 &&
      Math.abs(bar.height - 41) < 1 && style.borderBottomWidth === '1px' &&
      title.fontSize === '14px' && title.lineHeight === '20px' && title.fontWeight === '500' &&
      Math.abs(close.width - 24) < 1 && Math.abs(close.height - 24) < 1 &&
      Math.abs(closeIcon.width - 14) < 1 && Math.abs(closeIcon.height - 14) < 1 &&
      Math.abs(text.left - bar.left - parseFloat(style.paddingInlineStart)) < 1 &&
      text.left < (bar.left + bar.right) / 2 &&
      Math.abs((text.top + text.bottom - bar.top - bar.bottom) / 2) < 3 &&
      Math.abs(close.top - bar.top - 8) < 1 &&
      Math.abs(bar.right - close.right - 8) < 1 &&
      text.right < close.left;
  })()`;
  const scopeButton = '[role=dialog][data-open] button[data-slot=collapsible-trigger]';
  await chooseMailboxAction('连接详情');
  await check("document.querySelector('[role=dialog]')?.textContent.includes('Gmail 监听已注册')");
  await check("document.querySelector('[role=dialog]')?.textContent.includes('新邮件')");
  await check(
    "document.querySelector('[role=dialog]')?.textContent.includes('Gmail / Google Workspace')",
  );
  await check(
    "document.querySelector('[aria-label=服务状态]')?.textContent.replace(/\\s/g,'').includes('收件已授权发件未授权Gmail邮箱设置未授权')",
  );
  await check("document.querySelector('[role=dialog]')?.textContent.includes('连接信息')");
  await check(`(() => {
    const label = [...document.querySelectorAll('[role=dialog] dt')].find(x => x.textContent === '连接服务');
    const image = label?.nextElementSibling?.querySelector('img');
    const text = image?.nextElementSibling;
    if (!image?.naturalWidth || text?.textContent !== 'Gmail' || image.alt !== '') return false;
    const a = image.getBoundingClientRect(), b = text.getBoundingClientRect();
    return a.height === 14 && a.right < b.left && Math.abs(a.y + a.height/2 - b.y - b.height/2) < 1;
  })()`);

  await check(
    "document.querySelector('[role=dialog] [role=status]')?.textContent.includes('尚未测试')",
  );
  assert.match((await evaluate(dialogStyle)).backgroundImage, /radial-gradient\(/);
  assert.equal(await evaluate(centeredTitle), true);
  assert.equal(await evaluate("!!document.activeElement.closest('[role=dialog]')"), false);
  await check(`document.querySelector('${scopeButton}')?.textContent.includes('3 项')`);
  await evaluate(`document.querySelector('${scopeButton}').click()`);
  await check("document.querySelector('ul[aria-label=授权范围明细]')?.children.length===3");
  await check(
    "document.querySelector('ul[aria-label=授权范围明细]')?.textContent.includes('calendar.readonly')",
  );
  await evaluate(
    "[...document.querySelectorAll('[role=dialog] button')].find(x=>x.textContent==='测试连接').click()",
  );
  await check("document.querySelector('[role=dialog]')?.textContent.includes('测试通过')");
  const testTimestamp = "document.querySelector('[role=dialog] [role=status] time')?.dateTime";
  await check(`${testTimestamp} === '2026-12-14T04:50:00.000Z'`);
  await closeDialog();
  await chooseMailboxAction('连接详情');
  await check("document.querySelector('[role=dialog]')?.textContent.includes('Gmail 监听已注册')");
  assert.equal(await evaluate(testTimestamp), '2026-12-14T04:50:00.000Z');
  assert.equal(await evaluate('window.mailConnectionTestCalls'), 1);
  await evaluate(
    "[...document.querySelectorAll('[role=dialog] button')].find(x=>x.textContent==='测试连接').click()",
  );
  await check(`${testTimestamp} === '2026-12-14T04:51:00.000Z'`);
  if (process.argv.includes('--connection-test-only')) {
    await call('Emulation.setDeviceMetricsOverride', { width:390, height:844, deviceScaleFactor:1, mobile:false });
    await evaluate("document.documentElement.classList.add('dark')");
    await check(centeredTitle);
    assert.match((await evaluate(dialogStyle)).backgroundImage, /radial-gradient\(/);
    await closeDialog();
    await chooseMailboxAction('删除邮箱连接');
    await check(`(() => {
      const dialog = document.querySelector('[role=alertdialog]');
      const header = dialog?.querySelector('[data-slot=alert-dialog-header]');
      return header && getComputedStyle(header).backgroundImage.includes('radial-gradient') &&
        !dialog.querySelector('[data-dialog-corner-close]') &&
        !!dialog.querySelector('[data-slot=alert-dialog-cancel]');
    })()`);
    await evaluate("document.querySelector('[data-slot=alert-dialog-cancel]').click()");
    await check("!document.querySelector('[role=alertdialog][data-open]')");
    console.log(
      'Verified Gmail report, shared 41/14/24px dialog chrome (1440 light and 390 dark), and explicit confirmation cancellation.',
    );
    break regression;
  }
  await closeDialog();
  await chooseMailboxAction('账户设置');
  await check("[...document.querySelectorAll('[role=dialog] button')].some((b) => /编辑签名|新建签名/.test(b.textContent || ''))");
  await evaluate(`(() => {
    const btn = [...document.querySelectorAll('[role=dialog] button')].find((b) => /编辑签名|新建签名/.test(b.textContent || ''));
    if (!btn) throw new Error('Signature edit button not found inside account settings dialog');
    btn.click();
  })()`);
  await check("!!document.querySelector('[role=dialog] [contenteditable=true][aria-label=邮件签名]')");
  await evaluate(
    "(() => { const field=document.querySelector('[role=dialog] [contenteditable=true][aria-label=邮件签名]');field.focus(); })()",
  );
  await call('Input.insertText', { text: 'Updated signature' });
  await check(
    "document.querySelector('[role=dialog] [contenteditable=true][aria-label=邮件签名]')?.textContent.includes('Updated signature')",
  );
  await evaluate("document.querySelector('[role=dialog] button[type=submit]').click()");
  await check("window.savedSignature?.includes('Updated signature')");
  await closeDialog();
  assert.equal(await evaluate(`!!${first}.querySelector('[data-slot=spinner]')`), true);
  assert.equal(await evaluate(`!!${second}.querySelector('[data-slot=spinner]')`), true);
  assert.equal(await evaluate(`${second}.querySelector('[role=progressbar]').getAttribute('aria-valuenow')`), null);
  assert.equal(await evaluate(`${first}.querySelector('[role=progressbar]').getAttribute('aria-valuenow')`), '6');
  await evaluate(`${first}.querySelector('button').focus()`);
  await evaluate(
    `changeSync('mailbox-a',{state:'complete',syncedCount:10,totalCount:10, lastSyncedAt:'2026-01-01T12:00:00Z', lastCompletedAt:'2026-01-01T12:00:00Z'})`,
  );
  await check(state(first, 'complete'));
  await check(`${first}.textContent.includes('上次同步：')`);
  assert.equal(
    await evaluate(`(() => {
    const row = ${first};
    const label = row.querySelector('[role=status]').getBoundingClientRect();
    const slot = row.querySelector('[data-slot=account-row-status]').getBoundingClientRect();
    return Math.abs(label.right - slot.right) < 2;
  })()`),
    true,
    '完成时间应靠右对齐到三点菜单旁',
  );
  assert.equal(await evaluate(`${first}.querySelector('[role=progressbar]')===null`), true);
  assert.equal(await evaluate(`${first}.querySelector('time')?.dateTime`), '2026-01-01T12:00:00.000Z');
  assert.equal(await evaluate(`${first}.textContent.includes('10 / 10 封')`), false);
  assert.equal(
    await evaluate(
      `[...document.querySelectorAll('[data-sonner-toast]')].some(x=>x.textContent.includes('邮件同步完成'))`,
    ),
    false,
    '同步完成后不再弹出完成提示',
  );
  assert.equal(await evaluate(`document.activeElement===${first}.querySelector('button')`), true);
  await chooseMailboxAction('重新同步');
  await check(state(first, 'running'));
  await check(`!!${first}.querySelector('[data-slot=spinner]')`);
  assert.deepEqual(await evaluate('window.resyncCalls'), ['mailbox-a']);
  await evaluate(`${first}.querySelector('button').click()`);
  const resyncItem =
    "[...document.querySelectorAll('[role=menuitem]')].find(x=>x.textContent.trim()==='重新同步')";
  await check(`${resyncItem}?.getAttribute('aria-disabled')==='true'`);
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
  await evaluate(
    `changeSync('mailbox-a',{state:'complete',syncedCount:10,totalCount:10,lastSyncedAt:'2026-01-01T12:02:00Z',lastCompletedAt:'2026-01-01T12:00:00Z',lastManualCompletedAt:'2026-01-01T12:02:00Z'})`,
  );
  await check(state(first, 'complete'));
  assert.equal(await evaluate(`${first}.querySelector('[role=progressbar]')===null`), true);
  assert.equal(await evaluate(`${first}.querySelector('time')?.dateTime`), '2026-01-01T12:02:00.000Z');
  assert.deepEqual(await evaluate('window.resyncCalls'), ['mailbox-a']);
  await evaluate(`changeSync('mailbox-b',{state:'retrying',syncedCount:83,totalCount:null})`);
  await check(state(second, 'retrying'));
  assert.equal(
    await evaluate(
      `[...document.querySelectorAll('[data-sonner-toast]')].some(x=>x.textContent.includes('邮件同步暂停'))`,
    ),
    false,
  );
  await evaluate(
    `changeSync('mailbox-b',{state:'failed',syncedCount:83,totalCount:null,finishedAt:'2026-01-01T12:05:00Z'})`,
  );
  await check(state(second, 'failed'));
  await check(`${second}.textContent.includes('邮件同步暂停')`);
  await evaluate(`${second}.querySelector('button[aria-label^=重试同步]').click()`);
  await check(state(second, 'running'));
  assert.deepEqual(await evaluate('retryCalls'), ['mailbox-b']);
  await evaluate("localStorage.setItem('fcj-ui-theme','dark')");
  await call('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await openSettings();
  await check(state(first, 'complete'));
  await check(state(second, 'running'));
  assert.equal(await evaluate("document.documentElement.classList.contains('dark')"), true);
  assert.equal(await evaluate("document.querySelectorAll('[data-sonner-toast]').length"), 0);
  await call('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await chooseMailboxAction('删除邮箱连接');
  await check("document.querySelector('[role=alertdialog] button[type=submit]').disabled");
  assert.deepEqual(await evaluate('window.disconnectCalls'), []);
  await evaluate("document.querySelector('input[aria-label=确认邮箱地址]').focus()");
  await call('Input.insertText', { text: 'first@example.test' });
  await check("!document.querySelector('[role=alertdialog] button[type=submit]').disabled");
  await evaluate("document.querySelector('[role=alertdialog] button[type=submit]').click()");
  await check(`!${first}`);
  assert.deepEqual(await evaluate('window.disconnectCalls'), ['mailbox-a']);
  await call('Page.navigate', { url: `${previewOrigin.origin}/app/mail` });
  await check("!!document.querySelector('.mx-account')");
  // The account list can render before the separate async sync-state query.
  // Require the sync state to arrive, rather than asserting on that race.
  await check("!!document.querySelector('[data-mail-sync-state]')");
  await evaluate("sessionStorage.setItem('fixture-mode','sample')");
  await openSettings();
  const preview = row('studio@huayin.example');
  await check(`!!${preview}?.querySelector('button')`);
  await evaluate(`${preview}.querySelector('button').click()`);
  await check(`${resyncItem}?.getAttribute('aria-disabled')==='true'`);
  const sampleDetails =
    "[...document.querySelectorAll('[role=menuitem]')].find(node=>node.textContent.trim()==='连接详情')";
  await check('!!' + sampleDetails);
  await evaluate(sampleDetails + '.click()');
  await check("document.querySelector('[role=dialog]')?.textContent.includes('Gmail 邮箱设置已授权')");
  await call('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await check(centeredTitle);
  await evaluate(`document.querySelector('${scopeButton}').click()`);
  await check(
    "document.querySelector('ul[aria-label=授权范围明细]')?.textContent.includes('openid')",
  );
  const detailsStyle = await evaluate(dialogStyle);
  assert.match(detailsStyle.backgroundImage, /radial-gradient\(/);
  await evaluate(
    "[...document.querySelectorAll('[role=dialog] button')].find(x=>x.textContent==='测试连接').click()",
  );
  await check("document.querySelector('[role=dialog]')?.textContent.includes('测试通过')");
  assert.equal(await evaluate('window.liveMailRequests'), 0);
  await closeDialog();
  await call('Page.navigate', { url: `${previewOrigin.origin}/app/mail` });
  await check("!!document.querySelector('.mx-write')");
  await evaluate("document.querySelector('.mx-write').click()");
  await check("!!document.querySelector('.mx-mail-compose-dialog[data-open]')");
  assert.deepEqual(await evaluate(dialogStyle), detailsStyle);
  assert.equal(
    await evaluate("!!document.querySelector('.mx-mail-compose-dialog[data-open] [data-slot=dialog-header]')"),
    true,
  );
  await closeDialog();
  console.log(
    'Verified sync status, bottom-right completion/failure, preserved focus, retry and reload dedup (desktop light + mobile dark).',
  );
} finally {
  await browser?.close();
}
