import { startIsolatedChromium } from './isolated-chromium.mjs';
import { navigateDocument } from './document-ready.mjs';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const base = process.env.GETRICH_BROWSER_BASE_URL || process.env.GETRICH_PREVIEW_URL || 'http://localhost:4178';
const fixtureOrigin = new URL(base);
const fixtureTls = process.env.GETRICH_BROWSER_FIXTURE_TLS_SPKI;
const loopbackFixtureHost = fixtureTls && fixtureOrigin.hostname.endsWith('.example.test')
  ? fixtureOrigin.hostname
  : undefined;
const fixtureLoopback = loopbackFixtureHost
  ? [`--ignore-certificate-errors-spki-list=${fixtureTls}`]
  : [];
const auditDialogLayout = process.argv.includes('--dialog-loading-layout');
const layoutArgs = auditDialogLayout
  ? ['--blink-settings=primaryPointerType=1,availablePointerTypes=1']
  : [];
let browser;
integrationAudit: try {
  browser = await startIsolatedChromium({
    prefix: 'getrich-integrations-',
    extraArgs: [...fixtureLoopback, ...layoutArgs],
    loopbackFixtureHost,
  });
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
  await call('Runtime.enable');
  ws.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.method === 'Runtime.exceptionThrown') {
      console.error('BROWSER_EXCEPTION:', JSON.stringify(msg.params.exceptionDetails));
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      console.error('BROWSER_CONSOLE_ERROR:', JSON.stringify(msg.params.args));
    }
  });
  await call('Network.enable');
  // Limit the guard to runtime API calls; Vite also serves source modules with an /api/ segment.
  await call('Network.setBlockedURLs', {
    // The older substring matcher also matches https license comments in bundled SVG data URLs.
    urlPatterns: [{ urlPattern: 'data:*', block: false }],
    urls: [new URL('/api/*', base).href, 'https://*/*'],
  });
  await call('Page.addScriptToEvaluateOnNewDocument', {
    source: `{
      const channelScenario=sessionStorage.getItem('channel-scenario')||${JSON.stringify(process.argv.includes('--whatsapp-cloud-only')?'cloud':null)};
      const email=channelScenario?'channels-'+channelScenario+'@example.test':'settings@example.test';
      const dataSource=sessionStorage.getItem('fixture-mode')||'live';
      sessionStorage.setItem('fcj-demo-session-v1', JSON.stringify({email}));
      localStorage.setItem('fcj-account-profile:'+email, JSON.stringify({dataSource}));
      const native=window.fetch;
      if (${process.argv.includes('--whatsapp-cloud-only') && process.argv.includes('--desktop')}) {
        const server='https://settings.example.test';
        let subscription=0;
        window.cloudBridge=[];
        window.__TAURI_INTERNALS__={
          transformCallback:()=>++subscription,unregisterCallback:()=>{},
          invoke:async(command,args)=>{
            if(command==='desktop_bootstrap_state')return {activeServer:server,activeAccount:[server,email]};
            if(command==='desktop_restore_session')return true;
            if(command==='plugin:event|listen')return ++subscription;
            if(command==='desktop_get_settings')return {};
            if(command==='desktop_http_request'){
              if(args.serverUrl!==server)throw Error('Unexpected desktop server');
              const {path,method,body}=args.request;
              const url=new URL(path,server);
              if(url.origin!==server)throw Error('Unexpected desktop path');
              if(url.pathname.startsWith('/api/account/integrations/meta/whatsapp/')) {
                cloudBridge.push(method+' '+url.pathname.split('/whatsapp/')[1]);
              }
              const res=await window.fetch(url.pathname+url.search,{method,body:body||undefined});
              return {status:res.status,body:await res.text(),headers:Object.fromEntries(res.headers)};
            }
            return null;
          }
        };
      }
      window.zernioChecks=0;
      window.zernioStatus={state:'not_configured'};
      window.integrationRequests=[];
      window.revealCalls=[];
      if (${process.argv.some(arg=>['--vault-unlock-only','--vault-pin-only'].includes(arg))}) {
        const OriginalWorker=window.Worker;
        window.vaultLoginCalls=[];
        window.Worker=class {
          constructor(url,options) {
            if(!String(url).includes('native-worker')) return new OriginalWorker(url,options);
          }
          postMessage(message) {
            let result={items:[],folders:[],failures:0},ok=true,error;
            if(['login','loginVerified','autoLogin'].includes(message.kind)){
              const [,email,password,withPin]=message.args;
              const credentialsValid=message.kind==='autoLogin'?email===''&&withPin===true&&password===window.fixturePin:email==='vault@example.test'&&password==='fixture-master-password';
              window.vaultLoginCalls.push({kind:message.kind,credentialsValid});
              if(!credentialsValid){ok=false;error='保险库账号验证失败。';}
              else if(message.kind==='loginVerified'){this.verified=true;result=true;}
            }
            if(['resetPin','saveVerified'].includes(message.kind)){
              const config=message.args[0];
              if(!this.verified||!['804291','721459'].includes(config.pin)){ok=false;error='保险库账号未验证。';}
              else{
                window.fixturePin=config.pin;window.vaultPinConfigured=true;
                sessionStorage.setItem('fixture-vault-pin','1');sessionStorage.setItem('fixture-pin-code',config.pin);
                window.vaultLoginCalls.push({kind:message.kind,credentialsValid:true});result=vaultConfig();
              }
            }
            queueMicrotask(()=>this.onmessage?.({data:{id:message.id,ok,result,error}}));
          }
          terminate(){}
        };
      }
      window.inboxBound=false;
      window.inboxToken='fixture:0';
      window.replyRequests=[];
      window.inboxReplyAccepted=false;
      const socialAccounts=[
        {id:'fixture-wa',channel:'whatsapp',label:'Studio Business'},
        {id:'fixture-fb',channel:'facebook',label:'Studio FB page'},
      ];
      // Missing preferences follow the first binding. An explicit pause survives account edits.
      window.channelSettings={};
      window.inboxAccounts = [];
      window.inboxRevision=crypto.randomUUID();
      window.accountsUnavailable = false;
      window.bindingWrites = [];
      const channelFor = id => id === 'unavailable-fb' ? 'facebook' : id==='fixture-wa' ? 'whatsapp' : socialAccounts.find(a => a.id === id)?.channel;
      const buildInboxConfig=()=>{
        const channels=['instagram','facebook','whatsapp'].map(ch=>{
          const selectedCount=window.inboxAccounts.filter(id=>channelFor(id)===ch).length;
          const configuredEnabled=window.channelSettings[ch]?.enabled ?? (selectedCount>0);
          return {channel:ch,configuredEnabled,effectiveEnabled:window.zernio.enabled && configuredEnabled,selectedAccountCount:selectedCount};
        });
        return {
          configured:window.zernio.configured,
          serviceEnabled:window.zernio.enabled,
          accountsUnavailable:window.accountsUnavailable,
          revision:window.inboxRevision,
          accounts:window.accountsUnavailable ? [] : socialAccounts.concat(window.extraAccounts ?? []),
          selectedAccountIds:[...window.inboxAccounts],
          channelSettings:channels,
        };
      };
      window.frankfurter={apiUrl:'https://api.frankfurter.dev/v2',enabled:false,baseCurrency:'CNY',enabledAssets:['USD','EUR'],syncFrequency:'hourly',lastStatus:'unverified',lastCheckedAt:null};
      window.gmail={
        configured:false,
        enabled:true,
        revision:null,
        clientId:null,
        hasClientSecret:false,
        pubsubProjectId:null,
        pubsubTopic:null,
        pubsubSubscription:null,
        pubsubAudience:null,
        pubsubServiceAccountEmail:null,
        pubsubEnabled:false,
        syncEnabled:true,
        trackingEnabled:false,
        trackingAvailable:false,
        callbackUrl:'https://test.example.test/api/integrations/gmail/callback',
        pubsubWebhookUrl:'https://test.example.test/webhooks/gmail/pubsub',
        requiredScopes:['https://www.googleapis.com/auth/gmail.modify','https://www.googleapis.com/auth/gmail.settings.basic','openid','https://www.googleapis.com/auth/userinfo.email','https://www.googleapis.com/auth/userinfo.profile'],
        optionalScopes:['https://www.googleapis.com/auth/contacts.readonly','https://www.googleapis.com/auth/contacts.other.readonly'],
      };
      window.zernio={configured:false,enabled:true,revision:null,hasApiKey:false,hasWebhookSecret:false,webhookUrl:'https://test.example.test/webhooks/zernio'};
      window.googleTranslate={configured:false,enabled:true,revision:null,health:'not_connected',defaultTargetLanguage:'zh-CN'};
      window.vaultwarden={configured:${process.argv.some(arg=>['--vault-switch-only','--vault-unlock-only','--vault-pin-only'].includes(arg))},enabled:${process.argv.some(arg=>['--vault-switch-only','--vault-unlock-only','--vault-pin-only'].includes(arg))}&&sessionStorage.getItem('fixture-vault-disabled')!=='1',revision:sessionStorage.getItem('fixture-vault-rev')||'vault-rev1',health:sessionStorage.getItem('fixture-vault-disabled')==='1'?'disabled':'healthy'};
      window.vaultPinConfigured=sessionStorage.getItem('fixture-vault-pin')==='1';
      window.fixturePin=sessionStorage.getItem('fixture-pin-code')||'804291';
      const vaultConfig=()=>({revision:window.vaultwarden.revision,origin:'https://vault.example.test/vault',enabled:window.vaultwarden.enabled,verifiedVersion:'1.38.0',vaultEmail:'vault@example.test',hasPassword:true,hasPin:window.vaultPinConfigured});
      window.aiTranslation={configured:false,enabled:false,revision:null,verified:false,model:'gpt-5-mini'};
      window.etsy={configured:false,enabled:true,authorized:false,hasSharedSecret:false,health:'not_connected',revision:null,scopes:['address_r','address_w','email_r','listings_d','listings_r','listings_w','profile_r','profile_w','shops_r','shops_w','transactions_r','transactions_w'],shops:[],callbackUrl:'https://test.example.test/api/integrations/etsy/callback'};
      window.etsyWrites=[];
      const metaInitial=(provider)=>({
        configured:true,enabled:true,appId:'1234567890',configId:provider==='instagram'?'12345678':null,
        hasAppSecret:true,hasAccessToken:true,hasVerifyToken:true,connectedAccounts:1,revision:crypto.randomUUID(),
        confirmNonExpiring:false,
        grants:provider==='instagram'?[{accounts:1,grantedScopes:['instagram_basic','instagram_manage_messages'],expiresAtMs:null,nonExpiring:true}]:[],
        oauthCallbackUrl:'https://test.example.test/api/account/integrations/meta/'+provider+'/oauth/callback',
        webhookUrl:'https://test.example.test/webhooks/meta/'+provider
      });
      window.meta={facebook:metaInitial('facebook'),instagram:metaInitial('instagram')};
      window.metaWrites=[];
      window.pageSubscriptionRequests=[];
      window.threads={
        appId:'9876543210',hasAppSecret:true,enabled:true,revision:crypto.randomUUID(),
        callbackUrl:'https://test.example.test/api/account/integrations/meta/threads/oauth/callback',
        username:'fixture_threads',expiresAtMs:Date.now()+86400000,needsReauthorization:false
      };
      window.threadsRequests=[];
      const waitForThreads=${process.argv.includes('--threads-only')} && location.search.includes('meta=denied');
      window.copiedText='';
      Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async(value)=>{window.copiedText=value;}}});
      const naMarketplaces=[{marketplaceId:'US-fixture',name:'United States',countryCode:'US',isParticipating:true},{marketplaceId:'CA-fixture',name:'Canada',countryCode:'CA',isParticipating:true}];
      const euMarketplaces=[{marketplaceId:'DE-fixture',name:'Germany',countryCode:'DE',isParticipating:true}];
      const feMarketplaces=[{marketplaceId:'JP-fixture',name:'Japan',countryCode:'JP',isParticipating:true}];
      const naAuth={id:'11111111-1111-4111-8111-111111111111',name:'北美 fixture',region:'na',sellerId:'seller-na',hasRefreshToken:true,health:'healthy',marketplaces:naMarketplaces,selectedMarketplaceId:'US-fixture'};
      const euAuth={id:'22222222-2222-4222-8222-222222222222',name:'欧洲 fixture',region:'eu',sellerId:'seller-eu',hasRefreshToken:true,health:'healthy',marketplaces:euMarketplaces,selectedMarketplaceId:'DE-fixture'};
      window.amazonSp={configured:true,enabled:true,clientId:'fixture-lwa-client',hasClientSecret:true,hasRefreshToken:true,authorizations:[naAuth,euAuth],region:'na',selectedMarketplaceId:'US-fixture',defaultAuthorizationId:naAuth.id,marketplaces:naMarketplaces,health:'healthy',revision:'amazon-revision1'};
      window.amazonWrites=[];
      window.amazonMarkets=input=>{
        const grant=window.amazonSp.authorizations.find(a=>a.id===input.authorizationId);
        if (input.region==='na') return naMarketplaces;
        if (input.region==='eu') return euMarketplaces;
        if (input.refreshToken==='synthetic-au-token' || grant?.preset==='au')
          return [{marketplaceId:'AU-fixture',name:'Australia',countryCode:'AU',isParticipating:true}];
        return feMarketplaces;
      };
      const amazonAds={configured:true,enabled:true,authorized:true,hasClientSecret:true,
        health:'healthy',region:'na',clientId:'fixture-ads-client',profiles:[],revision:'fixture-ads-revision',
        callbackUrl:'https://test.example.test/api/integrations/amazon-ads/callback'};
      const shippingProviders=['ups','fedex','yuntu'];
      if (${process.argv.includes("--channels-only") || process.argv.includes("--meta-scope-only") || process.argv.includes("--official-channels-only")}) {
        window.zernio={...window.zernio,configured:true,revision:'rev-z1',hasApiKey:true};
        window.zernioStatus={state:'verified',accountCount:2,connectedCount:2,reconnectCount:0,parkedCount:0,
          authorizedAccounts:[{platform:'whatsapp',label:'Studio Business'},{platform:'facebook',label:'Studio FB page'}],
          channels:{whatsapp:{connectedCount:1,reconnectCount:0,parkedCount:0},facebook:{connectedCount:1,reconnectCount:0,parkedCount:0},instagram:{connectedCount:0,reconnectCount:0,parkedCount:0}}};
      }

      const caps={canConfigure:true,canToggle:true,canAuthorize:true,canSync:true,canWebhook:true,canHealthCheck:true};
      window.wechatBot={enabled:true,revision:'00000000-0000-4000-8000-000000000001',protocolVersion:'2.4.10',latestVersion:'2.5.0',
        updateAvailable:true,accounts:[{connectionId:'10000000-0000-4000-8000-000000000001',displayName:'旧账号',enabled:true,
          state:'expired',ownerHint:'***0001'}]};
      window.wechatFlow={cancelled:0,confirmed:0,renewals:[]};
      const emptyCloud={revision:null,enabled:false,verified:false,connected:false,wabaId:'',phoneId:'',displayNumber:'',
        testRecipient:'',hasCredentials:false,webhookUrl:'https://test.example.test/webhooks/meta/whatsapp'};
      window.cloud={...emptyCloud};
      window.cloudOps=[];
      window.cloudPages=[];
      window.cloudSends=[];
      window.expectedCloudValue='1234';
      window.cloudDeliveryStatus='sent';
      window.cloudResolutions=[];
      window.cloudUnresolved=null;
      window.cloudTestAttempts=[];
      window.cloudTestStatuses={};
      window.delayCloudRead=channelScenario==='cloud';
      const cloudTemplate={id:'1001',name:'order_ready',language:'en_US',category:'UTILITY',status:'APPROVED',
        reason:null,body:'Order {{1}} is ready for pickup.',parameters:1};
      window.cloudTemplates=[
        cloudTemplate,
        {...cloudTemplate,id:'1002',name:'delivery_update',body:'Track your delivery and save on your next order.',parameters:0,status:'REJECTED',reason:'INCORRECT_CATEGORY'},
        {...cloudTemplate,id:'1003',name:'media_example',body:'Here is the print proof for your approval.',parameters:null},
      ];
      // Keep the synthetic provider state across page reloads within the same account.
      const persistProviders=()=>{
        if(channelScenario==='live') sessionStorage.setItem('channel-providers',JSON.stringify({meta,wechatBot,channelSettings,inboxRevision}));
      };
      if(channelScenario){
        inboxAccounts.push('fixture-fb','fixture-wa');
        channelSettings.whatsapp={enabled:true};
        channelSettings.facebook={enabled:false};
        if(channelScenario==='orphan'||channelScenario==='retired'){
          socialAccounts.splice(0,1);
          if(channelScenario==='retired')window.inboxAccounts=['fixture-fb'];
        }
        wechatBot.accounts[0].state='connected';
        if(channelScenario==='live') Object.assign(window,JSON.parse(sessionStorage.getItem('channel-providers')||'{}'));
        if(channelScenario==='paused'){
          zernio.enabled=false;
          zernioStatus={state:'disabled'};
          wechatBot.accounts=[];
          Object.assign(meta.instagram,{hasAccessToken:false,grants:[],connectedAccounts:0});
        }
        if(channelScenario==='expired'){
          Object.assign(meta.instagram,{hasAccessToken:false,connectedAccounts:0});
          Object.assign(meta.instagram.grants[0],{nonExpiring:false,expiresAtMs:Date.now()-60000});
        }
        if(channelScenario==='instagram-pending') meta.instagram.connectedAccounts=0;
        if(channelScenario==='legacy-only') Object.assign(meta.facebook,{hasAccessToken:false,grants:[],connectedAccounts:0});
        if(channelScenario==='partial'||channelScenario==='empty') {
          const target=channelScenario==='partial'?meta.facebook:meta.instagram;
          Object.assign(target,{configured:false,enabled:false,appId:null,configId:null,hasAppSecret:false,
            hasAccessToken:false,hasVerifyToken:false,revision:null,connectedAccounts:0,grants:[]});
        }
      }
      const summary=(providerId, cfg)=>({providerId,enabled:cfg.enabled,configured:cfg.configured,health:cfg.health,runtimeState:!cfg.configured?'unconfigured':cfg.enabled?'active':'paused',revision:cfg.revision,capabilities:{...caps,canToggle:cfg.configured}});
      const lifecycleList=()=>({integrations:[
        {providerId:'gmail',enabled:window.gmail.enabled,configured:window.gmail.configured,health:window.gmail.configured?(window.gmail.enabled?'healthy':'disabled'):'not_connected',runtimeState:window.gmail.configured?(window.gmail.enabled?'active':'paused'):'unconfigured',connectedAccounts:window.gmail.configured?0:null,lastCheckedAt:null,updatedAt:null,revision:window.gmail.revision,capabilities:{...caps,canToggle:window.gmail.configured}},
        {providerId:'zernio',enabled:window.zernio.enabled,configured:window.zernio.configured,health:window.zernio.configured?(window.zernio.enabled?'healthy':'disabled'):'not_connected',runtimeState:window.zernio.configured?(window.zernio.enabled?'active':'paused'):'unconfigured',connectedAccounts:window.zernio.configured?2:null,lastCheckedAt:null,updatedAt:null,revision:window.zernio.revision,capabilities:{...caps,canSync:false,canToggle:window.zernio.configured}},
        {providerId:'frankfurter',enabled:window.frankfurter.enabled,configured:true,health:window.frankfurter.enabled?'healthy':'disabled',runtimeState:window.frankfurter.enabled?'active':'paused',connectedAccounts:null,lastCheckedAt:window.frankfurter.lastCheckedAt,updatedAt:null,revision:null,capabilities:{...caps,canAuthorize:false,canSync:false,canWebhook:false}},
        summary('google-translate',window.googleTranslate),
        summary('wechat-bot',{...wechatBot,configured:!!wechatBot.accounts.length,health:wechatBot.enabled?'healthy':'disabled'}),
        summary('etsy',window.etsy),
        summary('amazon-sp-api',window.amazonSp),
        ...shippingProviders.map(providerId=>summary(providerId,{configured:true,enabled:true,health:'healthy',revision:'shipping-'+providerId})),

        summary('vaultwarden',window.vaultwarden),
      ]});
      const now='2026-12-14T07:20:00.000Z';
      window.fetch=async (uri,init) => {
        const req = uri instanceof Request ? uri : new Request(new URL(uri,location.origin),init);
        const {pathname}=new URL(req.url);
        const method=req.method;
        const readBody=async () => JSON.parse(await req.clone().text());
        if (pathname === '/api/account/integrations/amazon-ads' && method === 'GET') return Response.json(amazonAds);
        if(pathname==='/api/account/session') return Promise.resolve(sessionStorage.getItem('fixture-session-expired')
          ? Response.json({error:'login_required'},{status:401}) : Response.json({email,isSuperAdmin:channelScenario!=='viewer',vaultwardenOrigin:window.vaultwarden.enabled?'https://vault.example.test/vault':undefined}));
        if(pathname==='/api/account/integrations/vaultwarden'&&method==='GET') {
          const status = Number(sessionStorage.getItem('fixture-config-error'));
          if (status) return Response.json({error:status===403?'forbidden':'unavailable'}, {status});
          return Response.json(vaultConfig());
        }
        if (method === 'GET' && pathname === '/api/account/integrations/medusa') {
          return Response.json({ configured:false, enabled:true, hasSecretApiKey:false, health:'not_connected', stores:[] });
        }
        const shippingProvider = pathname.split('/').at(-1);
        if (method === 'GET' && shippingProviders.includes(shippingProvider) && pathname === '/api/account/integrations/' + shippingProvider) {
          const secrets = { fedex:{hasSecretKey:false}, ups:{hasClientSecret:false}, yuntu:{hasAppSecret:false} };
          return Response.json({ configured:false, enabled:true, environment:'production', health:'not_connected', ...secrets[shippingProvider] });
        }
        if(pathname==='/api/account/integrations/vaultwarden/test'&&method==='POST') return Response.json({origin:'https://vault.example.test/vault',version:'1.38.0'});
        if(pathname==='/api/account/mail-preferences') return Promise.resolve(Response.json({}));
        if(pathname==='/api/account/chat/connections'){
          if(!channelScenario) return Response.json({error:'not_found'},{status:404});
          const sources=Object.entries(meta).filter(([name,cfg])=>cfg.hasAccessToken || (channelScenario==='legacy-only' && name==='facebook'));
          if(wechatBot.accounts.length) sources.push(['wechat',wechatBot]);
          const restricted=channelScenario==='partial'?'instagram':channelScenario==='paused'?'facebook':null;
          const connections=sources.map(([channel,cfg],index)=>({
            connectionId:channel==='wechat'?cfg.accounts[0].connectionId:'20000000-0000-4000-8000-00000000000'+index,
            provider:channel==='wechat'?'wechat_ilink':'meta',channel,displayName:channel,
            providerAccountId:'fixture-'+channel,providerIntegrationRef:channel==='wechat'?'wechat-bot':'meta-'+channel,
            workspaceId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',authGeneration:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            configurationRevision:cfg.revision,enabled:cfg.enabled,createdAt:now,updatedAt:now,
            authorizationState:channel===restricted?'insufficient_permissions':'authorized',
            connectionState:!cfg.enabled?'disabled':channel===restricted || (channelScenario==='instagram-pending' && channel==='instagram')?'pending_verification':'connected',
            capabilities:{archiveConversation:false,editMessage:false,fileAttachments:false,historyPagination:false,
              imageAttachments:false,initiateConversation:false,internalNotes:false,presence:false,readReceipts:false,
              replyWindowEnforced:true,textReply:true,unsendMessage:false},
          }));
          if(channelScenario==='cloud' && cloud.hasCredentials) {
            connections.push({...connections[0],provider:'meta',channel:'whatsapp',providerIntegrationRef:'meta-whatsapp',
              connectionId:'40000000-0000-4000-8000-000000000001',providerAccountId:cloud.phoneId,nativeAccountRef:cloud.phoneId,
              enabled:cloud.enabled,authorizationState:cloud.verified?'authorized':'unavailable',
              connectionState:cloud.connected?'connected':cloud.enabled?'pending_verification':'disconnected',
              displayName:cloud.displayNumber,configurationRevision:cloud.revision});
          }
          if(channelScenario==='partial-meta'){
            const failed=connections.find(c=>c.channel==='facebook');
            failed.authorizationState='unavailable';
            failed.connectionState='disconnected';
            return Response.json({connections,unavailableProviders:['meta']});
          }
          if(channelScenario==='legacy-only'){
            const existing=connections.find(c=>c.channel==='facebook');
            existing.provider='zernio';
            existing.providerIntegrationRef='zernio';
            existing.displayName='Existing FB account';
          }
          return Response.json({connections,unavailableProviders:[]});
        }
        if(pathname==='/api/account/chat/inbox/configuration'){
          if(method==='PUT'){
            const input=await readBody();
            if(input.revision!==window.inboxRevision || input.accountIds.some(x=>!socialAccounts.some(a=>a.id===x))) throw Error('Wrong inbox scope');
            window.inboxAccounts=[...input.accountIds];
            window.inboxRevision=crypto.randomUUID();
            window.inboxBound=window.inboxAccounts.includes('fixture-wa') && window.zernio.enabled && (window.channelSettings.whatsapp?.enabled ?? true);
          }
          return Response.json(buildInboxConfig());
        }
        if(pathname==='/api/account/chat/inbox/configuration/channel' && method==='PATCH'){
          const input=await readBody();
          if(input.revision!==window.inboxRevision) return Response.json({error:'integration_changed'},{status:409});
          if(typeof input.enabled==='boolean'){
            window.channelSettings[input.channel]={enabled:input.enabled};
          }
          if(Array.isArray(input.accountIds)){
            window.bindingWrites.push(input);
            if(window.holdBindingWrite) await new Promise(resolve=>{window.finishBindingWrite=resolve;});
            const others=window.inboxAccounts.filter(id=>channelFor(id)!==input.channel);
            const valid=input.accountIds.filter(id=>socialAccounts.some(a=>a.id===id && a.channel===input.channel));
            if(valid.length!==input.accountIds.length) return Response.json({error:'inbox_account_unavailable'},{status:422});
            window.inboxAccounts=[...others,...valid];
          }
          window.inboxRevision=crypto.randomUUID();
          persistProviders();
          window.inboxBound=window.inboxAccounts.includes('fixture-wa') && window.zernio.enabled && (window.channelSettings.whatsapp?.enabled ?? true);
          const updated=buildInboxConfig();
          if(!input.accountIds?.length) updated.accounts=[];
          return Response.json(updated);
        }
        if(pathname==='/api/account/chat/inbox' || pathname==='/api/account/chat/inbox/page'){
          const activeAccounts=socialAccounts.filter(a=>window.inboxAccounts.includes(a.id) && window.zernio.enabled && (window.channelSettings[a.channel]?.enabled ?? true));
          const waActive=activeAccounts.some(a=>a.id==='fixture-wa');
          return Response.json({accounts:activeAccounts,failedAccountIds:[],truncated:false,webhookChangeToken:window.inboxToken,
            conversations:waActive?[{id:'fixture-thread',accountId:'fixture-wa',channel:'whatsapp',name:'Live customer fixture',
              preview:'Live inbox preview',updatedAt:'2026-12-15T20:00:00Z',archived:false,unread:true}]:[]});
        }
        if(pathname==='/api/account/chat/inbox/messages'){
          const input=await readBody();
          if(!window.inboxBound||input.accountId!=='fixture-wa'||input.conversationId!=='fixture-thread') throw Error('Unbound message source');
          const messages=[{id:input.cursor?'old':'new',text:input.cursor?'Earlier inbox text':'Current inbox text <img src=no>',
            sentAt:input.cursor?'2026-12-14T20:00:00Z':'2026-12-15T20:00:00Z',outgoing:false}];
          if (!input.cursor && window.inboxReplyAccepted) messages.push({id:'reply',text:'Scoped reply',sentAt:'2026-12-15T20:05:00Z',outgoing:true,deliveryStatus:'delivered'});
          if (!input.cursor && window.inboxToken==='fixture:1') messages.push({id:'event',text:'Webhook wake-up fixture',sentAt:'2026-12-15T20:10:00Z',outgoing:false});
          return Response.json({messages,nextCursor:input.cursor?null:'older'});
        }
        if(pathname==='/api/account/chat/inbox/webhook-status'){
          return Response.json({configured:true,changeToken:window.inboxToken,lastEventAt:null,lastTestAt:null});
        }
        if(pathname==='/api/account/chat/inbox/reply'){
          if(method!=='POST') throw Error('Reply must be POST');
          const input=await readBody();
          if(!window.inboxBound||input.accountId!=='fixture-wa'||input.conversationId!=='fixture-thread'||!['Scoped reply','Different draft'].includes(input.text)) throw Error('Unbound reply source');
          window.replyRequests.push(input.idempotencyKey);
          if(input.text==='Different draft') return Response.json({error:'inbox_reply_refused'},{status:422});
          if(window.replyRequests.length===1) return Response.json({error:'inbox_reply_unconfirmed'},{status:502});
          window.inboxReplyAccepted=true;
          return Response.json({conversationId:'fixture-thread',messageId:'reply'});
        }
        if(pathname==='/api/account/integrations/credentials/reveal'){
          if(method!=='POST' || req.cache!=='no-store') throw Error('Unsafe reveal request');
          const {credential,revision,account_password,authorization_id}=await readBody();
          if(!account_password) throw Error('Missing explicit password verification');
          window.revealCalls.push(credential);
          if(account_password==='fixture-wrong-password') return Response.json({error:'credential_reauthentication_failed'},{status:403});
          if(account_password==='fixture-rate-limited-password') return Response.json({error:'too_many_attempts'},{status:429,headers:{'Retry-After':'60'}});
          if(account_password!=='fixture-account-password') throw Error('Unexpected fixture password');
          if (credential==='amazon_sp_refresh_token') {
            const grant=window.amazonSp.authorizations.find(a=>a.id===authorization_id);
            if (!grant || revision!==window.amazonSp.revision) return Response.json({error:'integration_changed'},{status:409});
            return Response.json({value:'synthetic-'+grant.preset+'-token'});
          }
          const keys={gmail_client_secret:'fixture-gmail-key',zernio_api_key:'fixture-zernio-key'};
          const expected=credential==='zernio_api_key'?window.zernio.revision:window.gmail.revision;
          if(revision!==expected || !(credential in keys)) return Response.json({error:'integration_changed'},{status:409});
          if(window.holdReveal) {
            req.signal.addEventListener('abort',()=>{window.revealAborted=true;},{once:true});
            await new Promise(resolve=>{window.finishReveal=resolve;});
          }
          return Response.json({value:keys[credential]});
        }
        if(pathname==='/api/integrations/gmail'){
          if(method==='PUT'){
            const body=await readBody();
            if(body.clientId!=='fixture-app'||body.clientSecret!=='fixture-gmail-key') throw Error('Wrong Gmail draft');
            if(!body.pubsubEnabled||body.pubsubProjectId!=='fixture-project'||body.pubsubAudience!==window.gmail.pubsubWebhookUrl) throw Error('Wrong staged Pub/Sub configuration');
            window.gmail={...window.gmail,clientId:body.clientId,configured:true,revision:'rev-1',hasClientSecret:true,enabled:true,pubsubProjectId:body.pubsubProjectId,pubsubAudience:body.pubsubAudience,pubsubEnabled:false};
          }
          return Promise.resolve(Response.json(window.gmail));
        }
        if(pathname==='/api/integrations/gmail/test')
          return Promise.resolve(Response.json({
            state:'unavailable',
            message:'配置格式校验通过；请先保存当前配置并授权邮箱，再测试实际连接。',
            callbackUrl:window.gmail.callbackUrl,
            pubsubWebhookUrl:window.gmail.pubsubWebhookUrl,
          }));
        if(pathname==='/api/account/integrations/zernio/configuration'){
          if(method==='PUT'){
            if((await readBody()).apiKey!=='fixture-zernio-key') throw Error('Wrong Zernio draft');
            window.zernio={...window.zernio,configured:true,enabled:true,revision:'rev-z1',hasApiKey:true};
            window.zernioStatus={state:'verified',accountCount:3,connectedCount:2,reconnectCount:1,parkedCount:0,
              authorizedAccounts:[{platform:'whatsapp',label:'Studio Business'},{platform:'facebook',label:'Studio FB page'}],
              channels:{whatsapp:{connectedCount:1,reconnectCount:0,parkedCount:0},facebook:{connectedCount:1,reconnectCount:0,parkedCount:0},instagram:{connectedCount:0,reconnectCount:1,parkedCount:0}}};
          }
          return Promise.resolve(Response.json(window.zernio));
        }
        if(pathname==='/api/mail/accounts') return Promise.resolve(Response.json({accounts:sessionStorage.getItem('fixture-gmail-authorized')?[{id:'a'.repeat(64),email:'authorized@example.test',provider:'google',authStatus:'active',canWrite:true,canDisconnect:true}]:[]}));
        if(pathname==='/api/account/integrations/lifecycle'){
          return Promise.resolve(Response.json(lifecycleList()));
        }
        const wxPath='/api/account/integrations/wechat-bot';
        if(pathname===wxPath && method==='GET') return Response.json(wechatBot);
        if(pathname.startsWith(wxPath+'/') && method==='POST'){
          const input=await readBody(), f=wechatFlow;
          if(pathname===wxPath+'/bind'){
            const target=wechatBot.accounts.find(x=>x.connectionId===input.connectionId);
            if(input.connectionId){
              if('displayName' in input) throw Error('Renewal must not rename an account');
              if(!target || input.revision!==wechatBot.revision) return Response.json({error:'integration_changed'},{status:409});
              f.renewals.push(input.connectionId);
            }
            Object.assign(f,{id:crypto.randomUUID(),displayName:input.displayName,step:0,target});
            return Response.json({id:f.id,state:'waiting',qrDataUrl:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4////fwAJ+wP+Op02MgAAAABJRU5ErkJggg=='});
          }
          if(pathname===wxPath+'/manage'){
            const account=wechatBot.accounts.find(x=>x.connectionId===input.connectionId);
            if(!account || input.revision!==wechatBot.revision) return Response.json({error:'integration_changed'},{status:409});
            if(input.action==='unbind') wechatBot.accounts=wechatBot.accounts.filter(x=>x!==account);
            else {account.enabled=input.action==='enable';account.state=account.enabled?'connected':'disabled';}
            wechatBot.revision=crypto.randomUUID();
            return Response.json(wechatBot);
          }
          if(pathname===wxPath+'/bind/cancel'){ f.cancelled++; return Response.json({ok:true}); }
          if(input.id!==f.id) throw Error('Wrong login session');
          if(pathname===wxPath+'/bind/poll'){
            const owner=f.target && !f.mismatch?f.target.ownerHint:'***0002';
            const reply=(state)=>Response.json({id:f.id,state,ownerHint:state==='confirming'?owner:null});
            if(f.expire) return reply('expired');
            if(f.hold) return new Promise(resolve=>{f.finish=()=>resolve(reply('confirming'));});
            if(f.target && f.step===0){f.step=3;return reply('confirming');}
            if(f.step===0){ f.step++; return reply('scanned'); }
            if(f.step===1){ f.step++; return reply('need_pin'); }
            if(f.step===2 && input.pin==='012345' && !input.confirm){f.step++;return reply('confirming');}
            if(f.step===3 && input.confirm && !input.pin){
              if(f.target && owner!==f.target.ownerHint) return Response.json({error:'wechat_reauthorization_mismatch'},{status:409});
              f.confirmed++;
              if(f.target) f.target.state=f.target.enabled?'connected':'disabled';
              else wechatBot.accounts.push({connectionId:crypto.randomUUID(),displayName:f.displayName,enabled:true,
                ownerHint:'***0002',state:'connected'});
              wechatBot.revision=crypto.randomUUID();
              return reply('confirmed');
            }
            throw Error('Invalid PIN or approval order');
          }
        }
        if(pathname==='/api/account/integrations/google-translate'){
          if(method==='PUT'){
            const input=await readBody();
            if(input.apiKey!=='synthetic-google-key') throw Error('Wrong Google draft');
            window.googleTranslate={...window.googleTranslate,configured:true,revision:'gt1',health:'unverified'};
          }
          return Response.json(window.googleTranslate);
        }
        if(pathname==='/api/account/integrations/meta/facebook/webhook'){
          window.pageSubscriptionRequests.push(method);
          if(method==='POST'){
            const input=await readBody();
            if(Object.keys(input).join(',')!=='expectedRevision') throw Error('Page credentials must remain server-side');
            if(input.expectedRevision!==window.meta.facebook.revision) return Response.json({error:'integration_changed'},{status:409});
            window.facebookWebhook=true;
          }
          return Response.json({active:!!window.facebookWebhook});
        }
        if(pathname.startsWith('/api/account/integrations/meta/whatsapp/')){
          const action=method+' '+pathname.split('/whatsapp/')[1];
          cloudOps.push(action);
          if(action==='GET configuration'){
            if(window.delayCloudRead) await new Promise(resolve=>{window.finishCloudRead=()=>{window.delayCloudRead=false;resolve()}});
            return Response.json(cloud);
          }
          const input=await readBody();
          const message=action==='POST templates/reconcile'?input.message:input;
          if((message.expectedRevision??null)!==cloud.revision)return Response.json({error:'integration_changed'},{status:409});
          if(action==='PUT configuration'){
            if(input.disconnect) window.cloud={...emptyCloud,revision:crypto.randomUUID()};
            else {
              if(!cloud.hasCredentials && (input.wabaId!=='100200300' || input.phoneId!=='400500600' ||
                 input.accessToken!=='synthetic-cloud-token' || input.appSecret!=='synthetic-cloud-secret' ||
                 input.verifyToken!=='synthetic-cloud-verify')) throw Error('Wrong Cloud configuration');
              if(cloud.hasCredentials && (input.appSecret || input.accessToken || input.verifyToken)) throw Error('Unexpected Cloud credential replacement');
              Object.assign(cloud,{enabled:input.enabled,wabaId:input.wabaId??cloud.wabaId,phoneId:input.phoneId??cloud.phoneId,
                testRecipient:(input.testRecipient??cloud.testRecipient).replace(/^\\+/,''),hasCredentials:true,verified:input.enabled||cloud.verified,
                displayNumber:input.enabled?'+1 202-555-0146':cloud.displayNumber,connected:false,revision:crypto.randomUUID()});
            }
            return Response.json(cloud);
          }
          if(!cloud.enabled||!cloud.verified)return Response.json({error:'integration_disabled'},{status:409});
          if(action==='POST verify'){
            if(Object.keys(input).length!==1)throw Error('Status verification must not rewrite configuration');
            if(window.cloudVerifyError){
              if(['whatsapp_token_invalid','whatsapp_phone_missing'].includes(cloudVerifyError))Object.assign(cloud,{verified:false,connected:false});
              return Response.json({error:cloudVerifyError},{status:cloudVerifyError==='whatsapp_phone_missing'?409:502});
            }
            return Response.json(cloud);
          }
          if(action==='POST templates/list'){
            cloudPages.push(input.after??null);
            if(input.after==='fixture-page-2')return Response.json({items:[{...cloudTemplate,id:'1004',name:'delivery_reminder',status:'PENDING'}],after:null});
            if(input.after)throw Error('Unknown after cursor');
            return Response.json({items:cloudTemplates,after:'fixture-page-2'});
          }
          if(action==='POST templates'){
            if(input.name!=='order_confirmed' || input.category!=='UTILITY' || input.language!=='en_US' ||
               input.body!=='Order {{1}} was confirmed.' || JSON.stringify(input.examples)!=='["1234"]')throw Error('Wrong Cloud template');
            const added={...cloudTemplate,id:'1005',name:input.name,body:input.body,status:'PENDING'};
            cloudTemplates.unshift(added);
            return Response.json({id:added.id,status:added.status});
          }
          if(action==='POST templates/send' || action==='POST templates/reconcile'){
            if(message.id==='1010'){
              if(message.name!=='hello_world'||message.language!=='en_US'||message.body!=='Hello World'||
                 message.values.length!==0||!message.requestId||'to' in message||cloud.testRecipient!=='12025550198')throw Error('Wrong test template');
              const prior=cloudTestStatuses[message.requestId];
              if(action==='POST templates/reconcile'){
                if(message.confirmed||input.resolution!==null)throw Error('Expected read-only lookup');
                return Response.json({unresolvedRequestId:null,requestStatus:prior??null});
              }
              if(message.confirmed!==true)throw Error('Expected explicit confirmation');
              cloudTestAttempts.push(message.requestId);
              if(prior==='refused')return Response.json({error:'whatsapp_refused'},{status:502});
              if(window.cloudTestError){
                if(cloudTestError!=='whatsapp_unconfirmed')cloudTestStatuses[message.requestId]='refused';
                return Response.json({error:cloudTestError},{status:502});
              }
              cloudTestStatuses[message.requestId]='accepted';
              return Response.json({deliveryStatus:'accepted'});
            }
            if(message.id!==cloudTemplate.id || message.name!==cloudTemplate.name ||
                message.language!==cloudTemplate.language || message.body!==cloudTemplate.body || message.values?.[0]!==expectedCloudValue ||
                message.values.length!==1 || !message.requestId || cloud.testRecipient!=='12025550198' || 'to' in message) throw Error('Unexpected template recipient or content');
            if(action==='POST templates/reconcile'){
              if(cloudUnresolved && cloudUnresolved!==message.requestId)throw Error('Must look up the exact uncertain send');
              if(window.acceptedButLost && !input.resolution){
                return Response.json({unresolvedRequestId:null,requestStatus:message.requestId===window.acceptedButLost?'accepted':null});
              }
              if (input.resolution && window.blockEarlyResolution) {
                return Response.json({error:'whatsapp_resolution_unavailable'},{status:409});
              }
              if(input.resolution===null){
                if(message.confirmed!==false) throw Error('Lookup must not confirm anything');
              }else{
                if(message.confirmed!==true || !cloudUnresolved || message.requestId!==cloudUnresolved ||
                  !['user_confirmed_sent','user_confirmed_not_sent'].includes(input.resolution)) throw Error('Wrong unresolved send');
                cloudResolutions.push({requestId:message.requestId,resolution:input.resolution});
                window.cloudUnresolved=null;
              }
              return Response.json({unresolvedRequestId:cloudUnresolved});
            }
            if(message.confirmed!==true) throw Error('Send requires explicit confirmation');
            cloudSends.push(message.requestId);
            if(window.loseCloudResponse){
              window.acceptedButLost=message.requestId;
              throw new TypeError('Fixture response lost after acceptance');
            }
            return Response.json({deliveryStatus:cloudDeliveryStatus});
          }
          throw Error('Unsupported WhatsApp request');
        }
        if(pathname.startsWith('/api/account/integrations/meta/threads/')){
          const action=method+' '+pathname.split('/').at(-1);
          window.threadsRequests.push(action);
          if(action==='GET configuration') {
            if(waitForThreads){
              window.threadsReady??=new Promise(resolve=>{window.releaseThreads=resolve;});
              await window.threadsReady;
            }
            return Response.json(window.threads);
          }
          if(action==='GET start') return Response.json({authorizeUrl:'https://example.test/oauth/authorize'});
          const input=await readBody();
          if(input.expectedRevision!==window.threads.revision) return Response.json({error:'integration_changed'},{status:409});
          if(action==='POST refresh'){
            window.threads={...window.threads,username:'verified_threads',revision:crypto.randomUUID()};
          } else if(action==='PUT configuration'){
            if(input.appSecret!=null && input.appSecret!=='fixture-replacement') throw Error('Unexpected secret');
            const reset=input.disconnect || input.appSecret || input.appId!==window.threads.appId;
            window.threads={...window.threads,appId:input.appId,enabled:input.enabled&&!input.disconnect,
              username:reset?null:window.threads.username,expiresAtMs:reset?null:window.threads.expiresAtMs,revision:crypto.randomUUID()};
          } else throw Error('Unsupported Threads request');
          return Response.json(window.threads);
        }
        const isMetaConfig=pathname.startsWith('/api/account/integrations/meta/') && pathname.endsWith('/configuration');
        if(isMetaConfig){
          const provider=pathname.split('/')[5];
          if(method==='PUT'){
            const input=await readBody();
            window.metaWrites.push({provider,input});
            if(window.failNextMetaSave){ window.failNextMetaSave=false; return Response.json({error:'integration_changed'},{status:409}); }
            if(window.deferNextMetaSave){
              window.deferNextMetaSave=false;
              const stale={...window.meta[provider],appId:input.appId,revision:crypto.randomUUID()};
              await new Promise(resolve=>{window.resolveMetaSave=resolve;});
              return Response.json(stale);
            }
            if(input.expectedRevision!==window.meta[provider].revision) return Response.json({error:'integration_changed'},{status:409});
            if(input.reuseFacebookSecret && input.appId!==window.meta.facebook.appId) return Response.json({error:'meta_app_mismatch'},{status:409});
            const current=window.meta[provider];
            const appId=input.appId || current.appId;
            const configId=input.configId==null?current.configId:input.configId||null;
            const confirmNonExpiring=input.confirmNonExpiring??current.confirmNonExpiring;
            const reset=input.disconnect || appId!==current.appId || configId!==current.configId ||
              input.appSecret || confirmNonExpiring!==current.confirmNonExpiring;
            window.meta[provider]={...current,enabled:input.enabled,appId,configId,confirmNonExpiring,revision:crypto.randomUUID(),
              ...(reset?{grants:[],connectedAccounts:0,hasAccessToken:false}:{})};
            persistProviders();
          }
          return Response.json(window.meta[provider]);
        }
        if(pathname==='/api/account/integrations/amazon-sp-api/test' && method==='POST'){
          const input=await readBody();
          window.amazonWrites.push({kind:'test',authorizationId:input.authorizationId||null,newAuthorization:input.newAuthorization,region:input.region,hasToken:!!input.refreshToken,hasSecret:!!input.clientSecret});
          if(input.newAuthorization && !input.refreshToken) throw Error('New authorization reused saved token');
          if (window.holdAmazon) await new Promise(resolve=>{window.finishAmazon=resolve;});
          if (window.failAmazon) return Response.json({state:'invalid_credentials',message:'授权失效，请更新令牌。',marketplaces:[]});
          return Response.json({state:'verified',message:'验证通过',marketplaces:window.amazonMarkets(input)});
        }
        if(pathname==='/api/account/integrations/amazon-sp-api'){
          if(method==='PUT'){
            const input=await readBody();
            if (window.rejectAmazonWrite) return Response.json({error:'invalid_credentials'},{status:400});
            window.amazonWrites.push({kind:'save',authorizationId:input.authorizationId||null,newAuthorization:input.newAuthorization,region:input.region,hasToken:!!input.refreshToken,hasSecret:!!input.clientSecret,name:input.name});
            if(input.revision!==window.amazonSp.revision || (input.newAuthorization && !input.refreshToken)) return Response.json({error:'invalid_request'},{status:400});
            const cfg=window.amazonSp;
            const old=cfg.authorizations.find(a=>a.id===input.authorizationId);
            if (!old && !input.newAuthorization) throw Error('Missing authorization identity');
            const marketplaces=window.amazonMarkets(input);
            const grant={id:old?.id||crypto.randomUUID(),preset:old?.preset||input.preset,name:input.name,
              region:input.region,sellerId:input.sellerId,hasRefreshToken:true,health:'healthy',marketplaces,
              lastCheckedAt:now,selectedMarketplaceId:input.selectedMarketplaceId||marketplaces[0].marketplaceId};
            const authorizations=old?cfg.authorizations.map(a=>a.id===old.id?grant:a):[...cfg.authorizations,grant];
            const primary=input.makeDefault||!cfg.configured ? grant : authorizations.find(a=>a.id===cfg.defaultAuthorizationId);
            window.amazonSp={...cfg,configured:true,enabled:true,clientId:input.clientId,hasClientSecret:true,hasRefreshToken:true,
              defaultAuthorizationId:primary.id,marketplaces:primary.marketplaces,region:primary.region,
              health:primary.health,selectedMarketplaceId:primary.selectedMarketplaceId,revision:crypto.randomUUID(),authorizations};
          }
          return Response.json(window.amazonSp);
        }
        if(pathname==='/api/account/integrations/etsy'){
          if(method==='PUT'){
            const input=await readBody();
            const hasSecret=typeof input.sharedSecret==='string' && input.sharedSecret.length>0;
            window.etsyWrites.push({keystring:input.keystring,hasSecret});
            if((!window.etsy.hasSharedSecret||window.etsy.keystring!==input.keystring)&&!hasSecret)
              return Response.json({error:'invalid_request'},{status:422});
            window.etsy={...window.etsy,configured:true,hasSharedSecret:true,keystring:input.keystring,revision:'et1',health:'unverified'};
          }
          return Response.json(window.etsy);
        }
        if(pathname.startsWith('/api/account/integrations/') && pathname.endsWith('/enabled') && method==='PATCH'){
          const providerId=pathname.split('/')[4];
          const input=await readBody();
          window.integrationRequests.push({method:'PATCH',providerId,input});
          if(window.failNextToggle){ window.failNextToggle=false; return Response.json({error:'integration_changed'},{status:409}); }
          if(providerId==='gmail'){ window.gmail={...window.gmail,enabled:input.enabled}; }
          if(providerId==='wechat-bot'){
            if(input.revision!==wechatBot.revision) return Response.json({error:'integration_changed'},{status:409});
            wechatBot.enabled=input.enabled;
            wechatBot.revision=crypto.randomUUID();
            persistProviders();
          }
          if(providerId==='zernio'){ window.zernio={...window.zernio,enabled:input.enabled}; window.zernioStatus=input.enabled?{state:'verified',accountCount:3,connectedCount:2,reconnectCount:1,parkedCount:0,authorizedAccounts:[],channels:{}}: {state:'disabled'}; }
          if(providerId==='frankfurter'){ window.frankfurter={...window.frankfurter,enabled:input.enabled,lastStatus:input.enabled?'healthy':'unverified',lastCheckedAt:input.enabled?now:null}; }
          if(providerId==='google-translate'){ window.googleTranslate={...window.googleTranslate,enabled:input.enabled,health:input.enabled?'unverified':'disabled'}; }
          if(providerId==='vaultwarden'){
            if(input.revision!==window.vaultwarden.revision)return Response.json({error:'integration_changed'},{status:409});
            window.vaultwarden={...window.vaultwarden,enabled:input.enabled,health:input.enabled?'healthy':'disabled',revision:window.vaultwarden.revision+'-next'};
            sessionStorage.setItem('fixture-vault-disabled',input.enabled?'0':'1');
            sessionStorage.setItem('fixture-vault-rev',window.vaultwarden.revision);
          }
          const integration=lifecycleList().integrations.find(x=>x.providerId===providerId);
          return Promise.resolve(Response.json({integration}));
        }
        if(pathname==='/api/account/integrations/zernio/test'){
          if(sessionStorage.getItem('fixture-session-expired')) return Promise.resolve(Response.json({error:'login_required'},{status:401}));
          return Promise.resolve(Response.json({state:'verified',accountCount:3,connectedCount:2,reconnectCount:1,parkedCount:0,channels:{},authorizedAccounts:[]}));
        }
        if(pathname==='/api/account/integrations/zernio/status'){
          if(sessionStorage.getItem('fixture-session-expired')) return Promise.resolve(Response.json({error:'login_required'},{status:401}));
          if(method && method!=='GET') throw Error('Unexpected remote write');
          window.zernioChecks++;
          return Promise.resolve(Response.json(window.zernioStatus));
        }
        if(pathname==='/api/account/integrations/frankfurter/test'){
          const input=await readBody();
          window.integrationRequests.push({method:method,input});
          return Promise.resolve(Response.json({state:'healthy',checkedAt:now,sampleDate:'2026-12-13',sampleRates:[{quote:'USD',rate:0.14}],message:'测试草稿结果'}));
        }
        if(pathname==='/api/account/integrations/frankfurter'){
          if(method==='PATCH'){
            const input=await readBody();
            window.integrationRequests.push({method:method,input});
            const next={...window.frankfurter,...input};
            window.frankfurter={...next,lastStatus:next.enabled?'healthy':'unverified',lastCheckedAt:next.enabled?now:null};
          }
          return Promise.resolve(Response.json(window.frankfurter));
        }
        if(pathname.startsWith('/api/')) return Promise.resolve(Response.json({error:'not_available'},{status:404}));
        return native(uri,init);
      };
    }`,
  });
  const check = async (expression, attempts = 100) => {
    for (let n = 0; n < attempts; n++) {
      if (await evaluate(expression).catch(() => false)) return;
      await wait(80);
    }
    throw Error(
      'Not observed: ' +
        expression +
        ': ' +
        (await evaluate('location.href + document.body.innerText.slice(0,900)')),
    );
  };
  const navigate = () =>
    call('Page.navigate', { url: base + '/app/settings/connections?category=social' });
  const open = async (provider) => {
    const button = `[role=article][aria-label="${provider}"] button`;
    await check(`!!document.querySelector('${button}')`);
    await evaluate(`document.querySelector('${button}').click()`);
    await check("!!document.querySelector('[role=dialog][data-open]')");
  };
  const buttonByText = (label) =>
    `[...document.querySelectorAll('[role=dialog] button')].find(x=>x.textContent.trim()===${JSON.stringify(label)})`;
  const testButton = buttonByText('测试连接');
  const saveButton = buttonByText('保存配置');
  const enter = (selector, value) =>
    evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype,'value').set.call(input,${JSON.stringify(value)});
    input.dispatchEvent(new Event('input',{bubbles:true}));
  })()`);
  const credentialPrompt = "document.getElementById('credential-step-up-password')";
  const confirmCredentialPassword = async (password='fixture-account-password') => {
    await check(credentialPrompt + "?.type==='password'");
    await enter('#credential-step-up-password', password);
    await check(credentialPrompt + ".closest('[role=dialog]').querySelector('[data-slot=dialog-footer] button[type=submit]')?.form === " + credentialPrompt + ".closest('form')");
    await evaluate(credentialPrompt + ".closest('[role=dialog]').querySelector('[data-slot=dialog-footer] button[type=submit]').click()");
    await check('!'+credentialPrompt);
  };
  const revealSaved = async (label, id, expectedValue, hideWhenBackgrounded = false) => {
    const input = `document.getElementById(${JSON.stringify(id)})`;
    const show = `document.querySelector(${JSON.stringify('[role=dialog] button[aria-label="显示' + label + '"]')})`;
    const hide = `document.querySelector(${JSON.stringify('[role=dialog] button[aria-label="隐藏' + label + '"]')})`;
    await check(input + "?.type==='password' && " + input + ".value==='' && " + show + " && !" + show + ".disabled");
    await evaluate(show + '.click()');
    await confirmCredentialPassword();
    await check(input + "?.type==='text' && " + input + ".readOnly && " + input + ".value===" + JSON.stringify(expectedValue));
    assert.equal(await evaluate(`[JSON.stringify(localStorage),JSON.stringify(sessionStorage)].some(x=>x.includes(${JSON.stringify(expectedValue)}))`), false);
    if (hideWhenBackgrounded) {
      await evaluate(`Object.defineProperty(document, 'hidden', {configurable:true, value:true});
        document.dispatchEvent(new Event('visibilitychange')); delete document.hidden;`);
    } else {
      await evaluate(hide + '.click()');
    }
    await check(input + "?.type==='password' && " + input + ".value===''");
  };
  const connectionHeading = "[...document.querySelectorAll('[role=dialog] [data-slot=frame-panel-title]')].some(title => title.textContent === '连接配置')";
  if (process.argv.includes('--wechat-bot')) {
    const click = async (label) => {
      const button = buttonByText(label);
      await check(`!!${button} && !${button}.disabled`);
      await evaluate(`${button}.click()`);
    };
    const escape = async () => {
      for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', {
        type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
      });
    };
    const checkLayout = async (overflow) => {
      await check("getComputedStyle(document.querySelector('[role=dialog][data-open]')).opacity === '1'");
      const measured = await evaluate(`(() => {
        const body=document.querySelector('[role=dialog] .business-dialog');
        const top=()=>[body.previousElementSibling,body.nextElementSibling].map(e=>e.getBoundingClientRect().top);
        const before=top();
        body.scrollTop=body.scrollHeight;
        return {wide:body.scrollWidth>body.clientWidth, scrolls:body.scrollTop>0, before, after:top()};
      })()`);
      assert.equal(measured.wide, false);
      assert.equal(measured.scrolls, overflow);
      assert.deepEqual(measured.before, measured.after);
    };
    await call('Emulation.setDeviceMetricsOverride', {width:1440,height:960,deviceScaleFactor:1,mobile:false});
    await navigate();
    await check("document.body.innerText.includes('官方插件有更新 · 2.5.0')");
    await evaluate("window.botOps=[];window.botPeer=new BroadcastChannel('getrich-query-sync');botPeer.onmessage=({data})=>botOps.push(data)");
    await open('微信 Bot');
    await check(connectionHeading);
    await checkLayout(false);
    await enter('#wechat-bot-name', '第二个微信');
    await click('生成二维码');
    await check("document.querySelector('img[alt=微信绑定二维码]')?.src.startsWith('data:image/png;base64,')");
    await check("document.body.innerText.includes('已扫码')");
    await check("document.querySelector('#wechat-bot-pin')?.type==='password'");
    await enter('#wechat-bot-pin', '012345');
    await click('提交验证码');
    await check("document.body.innerText.includes('***0002') && wechatFlow.confirmed===0");
    await check("!document.querySelector('#wechat-bot-pin') && !document.querySelector('img[alt=微信绑定二维码]')");
    assert.equal(await evaluate("[localStorage,sessionStorage].some(store=>JSON.stringify(store).includes(wechatFlow.id))"),false);
    await click('确认绑定');
    await check("wechatFlow.confirmed===1 && !!document.querySelector('[aria-label=解绑第二个微信]')");
    await check("botOps.some(o=>o.key?.[0]==='integrations' && o.key[1]==='provider' && o.key[3]==='wechat-bot')");
    await enter('#wechat-bot-name', '保留备注草稿');
    await evaluate("wechatFlow.expire=true;document.querySelector('[aria-label=重新授权旧账号]').click()");
    await check("document.body.innerText.includes('旧账号（***0001）') && document.body.innerText.includes('二维码已过期')");
    await evaluate("Object.assign(wechatFlow,{expire:false,mismatch:true})");
    await click('重新扫码');
    await click('确认重新授权');
    await check("document.body.innerText.includes('扫码微信与原账号不符') && wechatBot.accounts[0].state==='expired'");
    await evaluate("wechatFlow.mismatch=false");
    await click('重新扫码');
    await click('确认重新授权');
    await check("wechatFlow.confirmed===2 && document.querySelector('#wechat-bot-name')?.value==='保留备注草稿'");
    await check("wechatBot.accounts.length===2 && !document.querySelector('[aria-label=启用旧账号]').disabled");
    assert.equal(await evaluate("wechatFlow.renewals.length===3 && wechatFlow.renewals.every(id=>id===wechatBot.accounts[0].connectionId)"),true);
    await call('Emulation.setDeviceMetricsOverride', {width:390,height:570,deviceScaleFactor:1,mobile:false});
    // Chromium updates innerHeight before the dialog's dynamic viewport limit settles.
    await check(`(() => {
      const dialog = document.querySelector('[role=dialog][data-open]');
      const bounds = dialog.getBoundingClientRect();
      return innerHeight === 570 && parseFloat(getComputedStyle(dialog).maxHeight) <= innerHeight
        && bounds.top >= 0 && bounds.bottom <= innerHeight;
    })()`);
    await evaluate("document.querySelector('[aria-label=重新授权第二个微信]').scrollIntoView({block:'end'});document.querySelector('[aria-label=重新授权第二个微信]').click()");
    await check("wechatFlow.renewals.at(-1)===wechatBot.accounts[1].connectionId && document.body.innerText.includes('第二个微信（***0002）')");
    await check(`(() => {
      const qr=document.querySelector('img[alt=微信绑定二维码]')?.getBoundingClientRect();
      const body=document.querySelector('.business-dialog').getBoundingClientRect();
      return qr && qr.top>=body.top-1 && qr.bottom<=body.bottom+1;
    })()`);
    await checkLayout(true);
    await click('取消重新授权');
    await check("document.querySelector('#wechat-bot-name')?.value==='保留备注草稿' && wechatFlow.confirmed===2");
    await evaluate("document.querySelector('[aria-label=启用旧账号]').click()");
    await check("!wechatBot.accounts[0].enabled && wechatBot.accounts[1].enabled");
    await check("!document.querySelector('[aria-label=解绑旧账号]').disabled");
    await evaluate("document.querySelector('[aria-label=解绑旧账号]').click()");
    await check("!!document.querySelector('[role=alertdialog]')");
    await evaluate("[...document.querySelectorAll('[role=alertdialog] button')].find(b=>b.textContent.includes('确认解绑')).click()");
    await check("wechatBot.accounts.length===1 && !document.querySelector('[aria-label=解绑旧账号]')");
    await click('关闭');
    await check("!document.querySelector('[role=dialog]')");
    await evaluate("document.querySelector('[aria-label=\"启用微信 Bot\"]').click()");
    await check("!wechatBot.enabled");
    await evaluate("localStorage.setItem('fcj-ui-theme','dark')");
    await call('Emulation.setDeviceMetricsOverride', {width:390,height:570,deviceScaleFactor:1,mobile:false});
    await call('Page.navigate', {url:base+'/app/settings/connections?category=social&service=wechat-bot'});
    await check("document.documentElement.classList.contains('dark') && !!document.querySelector('#wechat-bot-name')");
    await evaluate("wechatFlow.expire=true");
    await enter('#wechat-bot-name', '待过期');
    await click('生成二维码');
    await check("!!document.querySelector('img[alt=微信绑定二维码]')");
    await checkLayout(true);
    await check("document.body.innerText.includes('二维码已过期')");
    await evaluate("Object.assign(wechatFlow,{expire:false,hold:true})");
    await click('重新扫码');
    await check("wechatFlow.cancelled===1 && !!document.querySelector('img[alt=微信绑定二维码]')");
    await check("typeof wechatFlow.finish==='function'");
    await escape();
    await check("wechatFlow.cancelled===2 && !document.querySelector('[role=dialog]')");
    await evaluate("wechatFlow.finish();wechatBot.updateAvailable=false");
    await open('微信 Bot');
    await check("!document.body.innerText.includes('官方插件有更新')");
    assert.equal(await evaluate("!!document.querySelector('img[alt=微信绑定二维码]') || document.body.innerText.includes('确认绑定')"),false);
    console.log('WeChat Bot mock: update, QR, PIN, scoped renewal, mismatch, expiry, cancellation and dialog layout PASS');
    break integrationAudit;
  }
  if (process.argv.includes('--dialog-request-races')) {
    await call('Page.navigate', { url: base + '/app/settings/connections' });
    await check("!!document.querySelector('[role=article][aria-label=FedEx] button')");
    const close = async () => {
      await evaluate("document.querySelector('[role=dialog][data-open] [data-dialog-corner-close]').click()");
      await check("!document.querySelector('[role=dialog]')");
    };
    await evaluate(`(() => {
      const original = window.fetch;
      const shipping = {
        fedex: { accountNumber:'123456789', hasSecretKey:true },
        ups: { accountNumber:'123456', clientId:'fixture-client', hasClientSecret:true },
        yuntu: { appId:'fixture-app', hasAppSecret:true },
      };
      Object.assign(window.etsy, { configured:true, authorized:true, keystring:'fixture-key', hasSharedSecret:true, revision:'fixture-revision' });
      Object.assign(window.googleTranslate, { configured:true, enabled:true, health:'healthy', revision:'gt-start' });
      const medusa = { configured:true, enabled:true, health:'healthy', revision:'store-initial',
        baseUrl:'https://old.example.test', hasSecretApiKey:true, selectedStoreId:'old',
        stores:[{id:'old',name:'Original store'}] };
      window.race = { failRead:false, lifecycle:0, configReads:0, writes:[], finish:null };
      window.fetch = async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const path = new URL(req.url).pathname;
        const prefix = '/api/account/integrations/';
        if (!path.startsWith(prefix)) return original(input, init);
        const [provider, action = 'save'] = path.slice(prefix.length).split('/');
        if (provider === 'lifecycle' && req.method === 'GET') race.lifecycle++;
        if (provider === 'codex') {
          const state = race.codex ?? 'connected';
          if (action === 'status') return Response.json({
            state, providerId:'openai-codex', installed:true, enabled:state!=='disabled', compatible:true,
            account:state==='connected' ? {authMode:'chatgpt', email:'test@example.test'} : null,
            pendingLoginId:state==='authorizing' ? 'current-login' : null,
            preferences:{updatedAt:'2026-12-01T00:00:00Z'}
          });
          if (action === 'models') return Response.json({items:[]});
          if (action === 'usage') return Response.json({available:false});
          if (action === 'login') {
            race.codex = 'authorizing';
            return Response.json({mode:'chatgpt_device_code',loginId:'current-login',userCode:'FIXTURE-CODE'});
          }
          if (action === 'logout') race.codex = 'disconnected';
          return Response.json({ok:true,state:race.codex ?? state,message:'fixture-connected'});
        }
        if (provider === 'medusa') {
          if (req.method === 'GET') return Response.json(medusa);
          const body = await req.json();
          const stores = [{id:'next',name:'New store'}];
          if (action === 'test') return Response.json({state:'verified',stores});
          race.store = body.selectedStoreId;
          return Response.json({...medusa,baseUrl:body.baseUrl,selectedStoreId:body.selectedStoreId,stores,revision:'store-saved'});
        }
        if (!shipping[provider] && !['amazon-ads', 'etsy', 'google-translate'].includes(provider)) return original(input, init);
        const shippingConfig = shipping[provider] && { configured:true, enabled:true, environment:'production',
          health:'healthy', revision:'fixture-revision', ...shipping[provider] };
        if (req.method === 'GET') {
          race.configReads++;
          if (race.failRead) return Response.json({ error:'unavailable' }, { status:503 });
          return shippingConfig ? Response.json(shippingConfig) : original(input, init);
        }
        const config = shippingConfig ?? await (await original(prefix + provider)).json();
        const result = action === 'disconnect' ? { disconnected:true, message:'late-disconnect' }
          : action === 'verify' ? { state:'verified', message:'late-verify', ...(provider === 'etsy' ? { refreshed:false, shops:[] } : { profiles:[] }) }
          : { ...config, revision:'saved-revision' };
        race.writes.push([provider, req.method, action]);
        return new Promise(resolve => { race.finish = () => resolve(Response.json(result)); });
      };
    })()`);
    const completeAfterReopen = async (name, provider, secret, action, label) => {
      if (action === 'save') await enter(secret, 'fixture-before-close');
      const button = buttonByText(label);
      await check(`${button}?.disabled === false`);
      await evaluate(`${button}.click()`);
      await check("typeof race.finish === 'function'");
      assert.equal(await evaluate(`document.querySelector('${secret}').matches(':disabled')`), true, `${name} must lock the draft while ${action} is pending`);
      assert.deepEqual(await evaluate('race.writes.splice(0)'), [[provider, action === 'save' ? 'PUT' : 'POST', action]]);
      await close();
      await open(name);
      await check(`!!document.querySelector('${secret}')`);
      await enter(secret, 'fixture-after-reopen');
      const reads = await evaluate('race.configReads');
      await evaluate('race.lifecycle = 0; race.finish(); race.finish = null');
      await check('race.lifecycle > 0');
      assert.equal(await evaluate('race.configReads'), reads, `${name} ${action} must not reload the new dialog`);
      assert.equal(await evaluate(`document.querySelector('${secret}').value`), 'fixture-after-reopen', `${name} ${action} overwrote a new draft`);
      assert.equal(await evaluate("document.querySelector('[role=dialog]').textContent.includes('late-')"), false);
      await close();
    };
    const trial = buttonByText('试算');
    const test = buttonByText('测试认证');
    for (const [name, provider, selector, secret] of [
      ['FedEx', 'fedex', '#fedex-account', '#fedex-secret-key'],
      ['UPS', 'ups', '#ups-account', '#ups-client-secret'],
      ['云途 (YunTu)', 'yuntu', '#yuntu-appid', '#yuntu-secret'],
    ]) {
      const field = `document.querySelector('${selector}')`;
      await open(name);
      await check(`!!${field}?.value && !!${trial}`);
      const originalValue = await evaluate(`${field}.value`);
      await enter(selector, 'old-draft');
      assert.deepEqual(await evaluate(`[${test}.disabled, ${saveButton}.disabled]`), [true, true], `${name} changed account must require fresh credentials`);
      await close();
      await evaluate('race.failRead = true');
      await open(name);
      await check("document.querySelector('[role=dialog]').textContent.includes('暂时无法读取')");
      assert.deepEqual(await evaluate(`[${field}?.value ?? '', ${test}?.disabled, ${saveButton}?.disabled, !!${trial}]`),
        ['', true, true, false], `${name} failed read must discard the old account and block actions`);
      await close();
      await evaluate('race.failRead = false');
      await open(name);
      await check(`${field}?.value === ${JSON.stringify(originalValue)} && !${test}.disabled && !${saveButton}.disabled && !!${trial}`);
      await completeAfterReopen(name, provider, secret, 'save', '保存配置');
    }
    await open('Google Translate');
    await check("document.querySelector('#gt-target-lang')?.textContent.includes('简体中文')");
    await completeAfterReopen('Google Translate', 'google-translate', '#gt-api-key', 'save', '保存配置');
    for (const [name, provider, secret, verify, disconnect] of [
      ['Amazon Ads', 'amazon-ads', '#ads-client-secret', '验证连接', '断开本地授权'],
      ['Etsy', 'etsy', '#etsy-shared-secret', '验证与识别店铺', '断开本地连接'],
    ]) {
      for (const [action, label] of [['save', '保存配置'], ['verify', verify], ['disconnect', disconnect]]) {
        await open(name);
        await completeAfterReopen(name, provider, secret, action, label);
      }
    }
    await open('Medusa');
    await check("document.querySelector('#medusa-store')?.textContent.includes('Original store')");
    await enter('#medusa-url', 'https://new.example.test');
    const verifyStore = buttonByText('只读验证连接');
    await check("!document.querySelector('#medusa-store') && "+verifyStore+'.disabled && '+saveButton+'.disabled');
    await enter('#medusa-secret', 'sk_fixture_new');
    await evaluate(verifyStore+'.click()');
    await check("document.querySelector('#medusa-store')?.textContent.includes('New store')");
    await evaluate(saveButton+'.click()');
    await check("race.store === 'next'");
    await close();
    await open('OpenAI Codex');
    const dialogIncludes = text => `document.querySelector('[role=dialog]').textContent.includes(${JSON.stringify(text)})`;
    const login = buttonByText('使用设备码授权（推荐远程服务端）');
    await check('!!'+buttonByText('断开账号'));
    await evaluate(testButton+'.click()');
    await check(dialogIncludes('fixture-connected')+' && !'+buttonByText('断开账号')+'.disabled');
    await evaluate(buttonByText('断开账号')+'.click()');
    await check(login+'?.disabled===false');
    assert.equal(await evaluate(dialogIncludes('fixture-connected')),false);
    await evaluate(login+'.click()');
    await check(dialogIncludes('FIXTURE-CODE')+' && !'+buttonByText('刷新状态')+'.disabled');
    await evaluate("race.codex='connected';"+buttonByText('刷新状态')+'.click()');
    await check('!!'+buttonByText('断开账号'));
    await evaluate("race.codex='disabled';"+buttonByText('刷新状态')+'.click()');
    await check(login+'?.disabled===true');
    assert.equal(await evaluate(dialogIncludes('FIXTURE-CODE')+' || !!'+buttonByText('取消授权')),false);
    await close();
    console.log('Shipping, Google Translate, commerce and Codex late responses and changed credentials PASS');
    break integrationAudit;
  }
  if (auditDialogLayout) {
    const providers = [
      ['Gmail', '/api/integrations/gmail', '[role=dialog] input[type=password]'],
      ['Zernio', '/api/account/integrations/zernio/configuration', '#zernio_api_key'],
      ['Google Translate', '/api/account/integrations/google-translate', '#gt-target-lang'],
      ['Vaultwarden', '/api/account/integrations/vaultwarden', '#vaultwarden-origin'],
      ['FedEx', '/api/account/integrations/fedex', '#fedex-account'],
      ['UPS', '/api/account/integrations/ups', '#ups-account'],
      ['云途 (YunTu)', '/api/account/integrations/yuntu', '#yuntu-appid'],
      ['Medusa', '/api/account/integrations/medusa', '#medusa-url'],
      ['Amazon SP-API', '/api/account/integrations/amazon-sp-api', '#sp-client-id', true],
      ['Amazon Ads', '/api/account/integrations/amazon-ads', '#ads-client-id', true],
      ['Etsy', '/api/account/integrations/etsy', '#etsy-keystring', true],
      ['Frankfurter', '/api/account/integrations/frankfurter', '#frankfurter-api-url'],
    ];
    const measure = () => evaluate(`(() => {
      const dialog = document.querySelector('[role=dialog][data-open]');
      const title = dialog.querySelector('[data-slot=dialog-header]');
      const footer = dialog.querySelector('[data-slot=dialog-footer], footer') ?? dialog.querySelector('.business-dialog').nextElementSibling;
      const { height } = dialog.getBoundingClientRect();
      return { height, titleTop: title.getBoundingClientRect().top, footerTop: footer.getBoundingClientRect().top };
    })()`);
    const assertLayout = async (provider, width) => {
      const problems = await evaluate(`(() => {
        const dialog = document.querySelector('[role=dialog][data-open]');
        const body = dialog.querySelector('.business-dialog');
        const form = body.querySelector('.integration-form');
        const rect = e => e.getBoundingClientRect();
        const issues = [];
        const bounds = rect(dialog);
        if (bounds.left < 0 || bounds.right > innerWidth || bounds.top < 0 || bounds.bottom > innerHeight ||
            body.scrollWidth > body.clientWidth + 1 || dialog.scrollWidth > dialog.clientWidth + 1) issues.push('viewport overflow');
        const fixed = () => ['dialog-header','dialog-footer'].map(slot => rect(dialog.querySelector('[data-slot='+slot+']')).top);
        const before = fixed();
        body.scrollTop = body.scrollHeight;
        if (fixed().some((top,i) => top !== before[i])) issues.push('header/footer moved');
        body.scrollTop = 0;
        const root = parseFloat(getComputedStyle(document.documentElement).fontSize);
        const stacked = form.clientWidth < 34 * root;
        const fields = form.querySelectorAll('[data-slot=workspace-input], [data-slot=input-group-control], [data-slot=select-trigger]');
        for (const field of fields) {
          if (!field.offsetWidth) continue;
          const control = field.closest('[data-slot=input-group]') || field;
          const row = field.closest('.integration-form-row');
          if (!row) continue;
          const expected = rect(row).left + (stacked ? 0 : root * 11.5);
          if (Math.abs(rect(control).left - expected) > 1 || Math.abs(rect(control).right - rect(row).right) > 1)
            issues.push('grid: ' + field.id + ' at ' + rect(control).left + ' expected ' + expected);
          if (rect(control).height !== root * 2 || getComputedStyle(field).fontSize !== '13px')
            issues.push('field: ' + field.id + ' height=' + rect(control).height + ' font=' + getComputedStyle(field).fontSize);
        }
        for (const grid of form.querySelectorAll('.integration-scopes')) {
          const items = Array.from(grid.children);
          for (const item of items) {
            if (Math.abs(rect(item).width - rect(items[0]).width) > 1 || getComputedStyle(item.querySelector('code')).fontSize !== '12px' ||
                item.scrollWidth > item.clientWidth + 1) issues.push('scope: ' + item.textContent);
          }
        }
        return issues;
      })()`);
      assert.deepEqual(problems, [], width + 'px ' + provider);
    };
    const shifts = [];
    const holdConfig = (path) => evaluate(`(() => {
      const originalFetch = window.fetch;
      window.releaseConfig = null;
      window.configReadAborted = false;
      window.fetch = (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        if (request.method !== 'GET' || new URL(request.url).pathname !== ${JSON.stringify(path)}) return originalFetch(input, init);
        window.fetch = originalFetch;
        return new Promise((resolve, reject) => {
          request.signal.addEventListener('abort', () => {
            window.configReadAborted = true;
            reject(request.signal.reason);
          }, { once: true });
          window.releaseConfig = () => originalFetch(request).then(resolve, reject);
        });
      };
    })()`);
    for (const width of [1440, 1024, 640, 390]) {
      await call('Emulation.setDeviceMetricsOverride', { width, height: width === 1440 ? 960 : width === 1024 ? 640 : 570, deviceScaleFactor: 1, mobile: false });
      await call('Page.navigate', { url: base + '/app/settings/connections' });
      for (const [provider, path, ready, opensWhenReady] of providers) {
        if (provider === 'Frankfurter' && width === 390) {
          // Leave enough vertical space that the viewport ceiling cannot hide a height jump.
          await call('Emulation.setDeviceMetricsOverride', { width, height: 820, deviceScaleFactor: 1, mobile: false });
        }
        const trigger = `document.querySelector(${JSON.stringify(`[role=article][aria-label="${provider}"] button`)})`;
        await check(`!!${trigger}`);
        if (provider === 'Frankfurter' && width === 390) {
          await evaluate("Object.assign(window.frankfurter, { lastStatus: 'healthy', lastCheckedAt: '2026-12-13T12:00:00Z' })");
        }
        await holdConfig(path);
        await evaluate(`${trigger}.click()`);
        await check("typeof window.releaseConfig === 'function'");
        if (opensWhenReady) {
          assert.equal(await evaluate(`${trigger}.getAttribute('aria-busy')`), 'true');
          assert.equal(await evaluate("!!document.querySelector('[role=dialog]')"), false, `${provider} must open at its loaded size`);
          const dots=await evaluate(`(() => {
            const spinner=${trigger}.querySelector('[data-slot=spinner]');
            return spinner ? [...spinner.children].map(d=>({width:d.getBoundingClientRect().width,animation:getComputedStyle(d).animationName,color:getComputedStyle(d).backgroundColor})) : [];
          })()`);
          assert.equal(dots.length,3,`${provider} uses the shared compact loading indicator`);
          assert.ok(dots.every(d=>d.width>0&&d.width<=4&&d.animation==='bounce'&&d.color===dots[0].color),`${provider} compact indicator geometry`);
          if (provider === 'Etsy') {
            if (width === 1440) {
              await evaluate(`${trigger}.click()`);
            } else {
              await evaluate(`document.querySelector('[role=article][aria-label="Google Translate"] button').click()`);
              await check("!!document.querySelector('#gt-target-lang')");
            }
            await check('window.configReadAborted === true');
            if (width !== 1440) {
              await evaluate("document.querySelector('[role=dialog][data-open] [data-dialog-corner-close]').click()");
              await check("!document.querySelector('[role=dialog]')");
            }
            assert.equal(await evaluate("!!document.querySelector('[role=dialog]')"), false, 'cancelled read cannot open Etsy');
            await holdConfig(path);
            await evaluate(`${trigger}.click()`);
            await check("typeof window.releaseConfig === 'function'");
          }
        } else {
          await check("getComputedStyle(document.querySelector('[role=dialog][data-open]')).opacity === '1'");
        }
        const loading = opensWhenReady ? null : await measure();
        await evaluate('window.releaseConfig()');
        await check(`!!document.querySelector(${JSON.stringify(ready)})`);
        await check("getComputedStyle(document.querySelector('[role=dialog][data-open]')).opacity === '1'");
        const loaded = await measure();
        await assertLayout(provider, width);
        if (width === 640 && provider === 'Gmail') {
          const clientId = "document.getElementById('gmail-client-id')";
          assert.equal(await evaluate("matchMedia('(pointer: none)').matches"), true);
          await call('Emulation.setTouchEmulationEnabled', { enabled: true });
          assert.equal(await evaluate("matchMedia('(pointer: coarse)').matches"), true);
          assert.equal(await evaluate(`getComputedStyle(${clientId}).fontSize`), '16px');
          await call('Emulation.setTouchEmulationEnabled', { enabled: false });
        }
        if (!loading) {
          await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
          assert.deepEqual(await measure(), loaded, `${provider} stays at its opening size`);
          console.log(`${width}px ${provider}: opened at ${loaded.height}px after configuration loaded`);
        } else {
          console.log(`${width}px ${provider}: ${loading.height}px loading → ${loaded.height}px loaded`);
          for (const key of Object.keys(loading)) {
            if (Math.abs(loading[key] - loaded[key]) > 2) shifts.push({ width, provider, key, loading: loading[key], loaded: loaded[key] });
          }
        }
        if (provider === 'Frankfurter') {
          for (const [action, next] of [['全选', '清空'], ['清空', '全选']]) {
            await evaluate(buttonByText(action) + '.click()');
            await check('!!' + buttonByText(next));
            const edited = await measure();
            console.log(`${width}px ${provider} ${action}: ${loaded.height}px → ${edited.height}px`);
            assert.equal(await evaluate(`(() => {
              const chips = document.querySelector('[data-slot=combobox-chips]');
              return chips.scrollWidth <= chips.clientWidth + 1;
            })()`), true, `${width}px Frankfurter asset field fits horizontally`);
            for (const key of Object.keys(loaded)) {
              if (Math.abs(loaded[key] - edited[key]) > 2) shifts.push({ width, provider, action, key, loaded: loaded[key], edited: edited[key] });
            }
            if (action === '全选') {
              const input = 'input[aria-label="参考资产"]';
              await evaluate("document.querySelector('[aria-label=展开参考资产]').click()");
              await check("!!document.querySelector('[data-slot=combobox-content][data-open]')");
              await evaluate(`document.querySelector(${JSON.stringify(input)}).focus()`);
              await call('Input.insertText', { text: 'JPY' });
              const yen = "[...document.querySelectorAll('[role=option]')].find(item=>item.textContent.includes('JPY'))";
              await check(`!!${yen} && ${yen}.getAttribute('aria-selected')==='true'`);
              await evaluate(`${yen}.click()`);
              await check('!!' + buttonByText('全选'));
              await evaluate(buttonByText('全选') + '.click()');
              await check('!!' + buttonByText('清空'));
            }
          }
        }
        await evaluate("document.querySelector('[role=dialog][data-open] [data-dialog-corner-close]').click()");
        await check("!document.querySelector('[role=dialog]')");
      }
    }
    assert.deepEqual(shifts, [], 'Loading and loaded dialog geometry');
    break integrationAudit;
  }
  if (process.argv.some(arg=>['--vault-pin-only','--vault-unlock-only'].includes(arg))) {
    await call('Page.navigate', {url:base+'/app/settings/connections?category=tools'});
    await open('Vaultwarden');
    await check("!!document.querySelector('#vault-setup-code')");
    assert.equal(await evaluate("document.querySelector('#vault-setup-code').type"),'password');
    await enter('#vaultMasterPassword','fixture-master-password');
    await enter('#vault-setup-code','804291');
    await evaluate(buttonByText('验证并启用')+'.click()');
    await check("window.vaultPinConfigured && !document.querySelector('[role=dialog][data-open]')");
    assert.equal(await evaluate("!!document.getElementById('credential-step-up-password')"),false);
    await navigateDocument(call, evaluate, base+'/app/settings/connections?category=tools');
    await open('Vaultwarden');
    await check("!!"+buttonByText('重置解锁码')+" && !document.querySelector('#vault-setup-code')");
    await evaluate(buttonByText('重置解锁码')+'.click()');
    const recoveryPassword="[role=dialog] input[type=password]:not([inputmode=numeric]):not(#vaultMasterPassword)";
    const recoveryPin="[role=dialog] input[inputmode=numeric]";
    await check("!!"+buttonByText('确认重置'));
    for (const width of [1440, 390, 320]) {
      await call('Emulation.setDeviceMetricsOverride', {width,height:900,deviceScaleFactor:1,mobile:false});
      await check(`innerWidth === ${width} && [...document.querySelectorAll('[role=dialog]')].some(d =>
        d.textContent.includes('确认重置') && getComputedStyle(d).opacity === '1' &&
        d.getBoundingClientRect().width <= innerWidth - 30 && d.getAnimations().every(a => a.playState !== 'running'))`);
      const geometry=await evaluate(`(() => {
        const dialog=[...document.querySelectorAll('[role=dialog]')].find(d=>d.textContent.includes('确认重置'));
        const body=dialog.querySelector('.business-dialog');
        const code=body.querySelector('input[inputmode=numeric]').parentElement;
        const bodyRight=body.getBoundingClientRect().right;
        return {dialog:dialog.clientWidth,body:body.clientWidth,scroll:body.scrollWidth,code:code.getBoundingClientRect().width,
          form:body.querySelector('form').getBoundingClientRect().width,viewport:innerWidth,
          overflow:[...body.querySelectorAll('*')].filter(e=>e.getBoundingClientRect().right>bodyRight+0.5||e.dataset?.slot?.startsWith('input-group')).map(e=>({tag:e.tagName,slot:e.dataset?.slot,excess:Math.round((e.getBoundingClientRect().right-bodyRight)*10)/10,width:e.getBoundingClientRect().width,flex:getComputedStyle(e).flex,min:getComputedStyle(e).minWidth}))};
      })()`);
      assert.ok(geometry.scroll<=geometry.body+1 && geometry.code<=geometry.body+1 && geometry.dialog<=width-30, JSON.stringify(geometry));
    }
    await call('Emulation.setDeviceMetricsOverride', {width:1440,height:900,deviceScaleFactor:1,mobile:false});
    await enter(recoveryPassword,'fixture-master-password');
    await enter(recoveryPin,'721459');
    await evaluate(buttonByText('确认重置')+'.click()');
    await check("window.fixturePin==='721459' && !"+buttonByText('确认重置'));
    await call('Page.navigate',{url:base+'/app/tools'});
    const vaultCard = "document.querySelector('main button[aria-label=打开保险箱]')";
    await check(`!!${vaultCard}`);
    await evaluate(`${vaultCard}.focus(); ${vaultCard}.click()`);
    const focusedPin = "location.pathname==='/app/tools/vault' && document.activeElement?.id==='vault-unlock-code'";
    await check(focusedPin);
    await call('Input.insertText',{text:'12'});
    assert.equal(await evaluate("document.querySelector('#vault-unlock-code').value"), '12');
    await navigateDocument(call, evaluate);
    await check(focusedPin);
    assert.equal(await evaluate("document.activeElement.value"), '');
    const pageButton=label=>`[...document.querySelectorAll('button')].find(x=>x.textContent.trim()===${JSON.stringify(label)})`;
    await check("!!document.querySelector('#vault-unlock-code') && !!"+pageButton('找回解锁码'));
    assert.equal(await evaluate(`(() => {
      const form=document.getElementById('vault-unlock-code').closest('form');
      const section=form.closest('section');
      const code=document.getElementById('vault-unlock-code').parentElement.getBoundingClientRect();
      const submit=form.querySelector('button[type=submit]').getBoundingClientRect();
      return !section.textContent.includes('设置解锁码')&&!section.textContent.includes('官方 Web')&&
        Math.abs(code.width-submit.width)<1&&section.scrollWidth<=section.clientWidth+1;
    })()`),true,'Locked vault keeps only aligned unlock controls and recovery');
    assert.equal(await evaluate("document.querySelector('#vault-unlock-code').getAttribute('autocomplete')"),'off');
    assert.equal(await evaluate("!!"+pageButton('使用搞钱办登录密码')),false);
    await call('Input.insertText',{text:'721459'});
    assert.equal(await evaluate("window.vaultLoginCalls.length"), 0, 'Typing must not submit the PIN');
    await evaluate(pageButton('解锁保险库')+'.click()');
    await check('!!'+pageButton('锁定保险库'));
    await evaluate(pageButton('锁定保险库')+'.click()');
    await check(focusedPin);
    await check("document.querySelector('#vault-unlock-code')?.value==='' && !!"+pageButton('找回解锁码'));
    await evaluate(pageButton('找回解锁码')+'.click()');
    await check("!!"+buttonByText('确认重置'));
    await enter(recoveryPassword,'wrong-master-password');
    await enter(recoveryPin,'804291');
    await evaluate(buttonByText('确认重置')+'.click()');
    await check("window.fixturePin==='721459' && document.body.textContent.includes('保险库账号验证失败')");
    assert.equal(await evaluate("window.vaultLoginCalls.some(call=>call.kind==='resetPin')"),false);
    await enter(recoveryPassword,'fixture-master-password');
    await enter(recoveryPin,'804291');
    await evaluate(buttonByText('确认重置')+'.click()');
    await check("window.fixturePin==='804291' && !"+buttonByText('确认重置'));
    await enter('#vault-unlock-code','804291');
    await evaluate(pageButton('解锁保险库')+'.click()');
    await check('!!'+pageButton('锁定保险库'));
    assert.equal(await evaluate("!!document.getElementById('credential-step-up-password')"),false);
    await evaluate("sessionStorage.setItem('fixture-config-error','403')");
    await navigateDocument(call, evaluate);
    await check("document.body.textContent.includes('当前无权访问保险库')");
    assert.equal(await evaluate("!!document.querySelector('#vault-unlock-code') || !!"+pageButton('刷新核对')), false);
    await evaluate("sessionStorage.setItem('fixture-config-error','503')");
    await navigateDocument(call, evaluate);
    await check("document.body.textContent.includes('暂时无法读取保险库配置') && !!"+pageButton('刷新核对'));
    await evaluate("sessionStorage.removeItem('fixture-config-error');"+pageButton('刷新核对')+'.click()');
    await check(focusedPin);
    assert.equal(await evaluate("document.activeElement.value"), '');
    console.log('Vault PIN setup, recovery, login, unlock, permission denial and retry PASS (synthetic worker)');
    break integrationAudit;
  }
  if (process.argv.includes('--vault-switch-only')) {
    await call('Page.navigate', { url: base + '/app/settings/connections?category=tools' });
    const vaultSwitch="document.querySelector('[role=switch][aria-label=\"启用 Vaultwarden\"]')";
    const vaultCard="document.querySelector('[role=article][aria-label=Vaultwarden]')";
    await check(vaultSwitch+"?.getAttribute('aria-checked')==='true'");
    await evaluate(vaultSwitch+".click()");
    await check(vaultSwitch+"?.getAttribute('aria-checked')==='false' && window.vaultwarden.enabled===false");
    await check(vaultCard+"?.textContent.includes('已停用') && "+vaultCard+"?.textContent.includes('配置')");
    await navigateDocument(call, evaluate);
    await check(vaultSwitch+"?.getAttribute('aria-checked')==='false'");
    await evaluate('window.failNextToggle=true;'+vaultSwitch+'.click()');
    await check(vaultSwitch+"?.getAttribute('aria-checked')==='false' && !"+vaultSwitch+"?.disabled && document.body.textContent.includes('配置已在其他窗口更新')");
    await evaluate(vaultSwitch+'.click()');
    await check(vaultSwitch+"?.getAttribute('aria-checked')==='true' && window.vaultwarden.enabled===true");
    console.log('Vaultwarden card enable/disable, persisted revision, conflict rollback PASS');
    break integrationAudit;
  }
  if (process.argv.includes('--new-services-only')) {
    await call('Page.navigate', { url: base + '/app/settings/connections?category=tools&service=google-translate' });
    await check("!!document.querySelector('#gt-api-key')");
    assert.equal(await evaluate("!!document.querySelector('[role=switch][aria-label=\"启用 Google Translate\"]')"), false);
    await enter('#gt-api-key', 'synthetic-google-key');
    await evaluate(saveButton + '.click()');
    await check("document.body.textContent.includes('Google Translate 配置已保存，尚未验证。')");
    const googleSwitch = "document.querySelector('[role=switch][aria-label=\"启用 Google Translate\"]')";
    await check(googleSwitch + "?.getAttribute('aria-checked')==='true'");
    await evaluate("document.querySelector('[role=dialog] button[aria-label=关闭]').click()");
    await check("!document.querySelector('[role=dialog][data-open]')");
    await evaluate('window.failNextToggle=true;' + googleSwitch + '.click()');
    await check("document.body.textContent.includes('配置已在其他窗口更新') && " + googleSwitch + "?.getAttribute('aria-checked')==='true'");
    await evaluate(googleSwitch + '.click()');
    await check(googleSwitch + "?.getAttribute('aria-checked')==='false'");
    assert.equal(await evaluate("JSON.stringify(localStorage).includes('synthetic-google-key')"), false);

    await call('Page.navigate', { url: base + '/app/settings/connections?category=commerce&service=etsy&oauth=denied' });
    await check("!!document.querySelector('#etsy-keystring') && document.body.textContent.includes('授权已取消')");
    await check("!new URLSearchParams(location.search).has('oauth')");
    await enter('#etsy-keystring', 'first-fixture');
    await check(saveButton + ' && ' + saveButton + '.disabled');
    assert.deepEqual(await evaluate('window.etsyWrites'), []);
    await enter('#etsy-shared-secret', 'synthetic-etsy-secret');
    await check('!' + saveButton + '.disabled');
    await evaluate(saveButton + '.click()');
    await check("document.querySelector('[role=dialog]').textContent.includes('配置已保存')");
    await check("document.querySelector('#etsy-shared-secret').type==='password' && document.querySelector('#etsy-shared-secret').value===''");
    await check(saveButton + '.disabled');
    await evaluate(saveButton + '.click()');
    assert.deepEqual(await evaluate('window.etsyWrites'), [{ keystring: 'first-fixture', hasSecret: true }]);
    await check("document.querySelector('[role=dialog]').textContent.includes('申请 · 12 项')");
    await check("document.querySelector('[role=dialog]').textContent.includes('listings_d')");
    await evaluate("document.querySelector('[aria-label=复制回调地址]').click()");
    await check("window.copiedText===window.etsy.callbackUrl");
    await enter('#etsy-keystring', 'replacement-fixture');
    await check(saveButton + '.disabled');
    assert.equal(await evaluate('window.etsyWrites.length'), 1);
    assert.equal(await evaluate("JSON.stringify(localStorage).includes('synthetic-etsy-secret')"), false);
    // Requested scopes are not proof of actual consent.
    await evaluate("document.querySelector('[role=dialog] [aria-label=关闭]').click(); window.etsy={...window.etsy,authorized:true,grantedScopes:['shops_r','listings_w']}");
    await check("!document.querySelector('[role=dialog][data-open]')");
    await open('Etsy');
    await check("document.querySelector('[role=dialog]').textContent.includes('已授予 2/12 项')");
    assert.equal(await evaluate("document.querySelectorAll('[role=dialog] [aria-label=已授权]').length"),2);
    await evaluate("document.querySelector('[role=dialog] [aria-label=关闭]').click(); delete window.etsy.grantedScopes");
    await check("!document.querySelector('[role=dialog][data-open]')");
    await open('Etsy');
    await check("document.querySelector('[role=dialog]').textContent.includes('现有令牌权限未确认')");
    assert.equal(await evaluate("document.querySelectorAll('[role=dialog] [aria-label=已授权]').length"),0);
    console.log('Google/Etsy save guards, no duplicate writes, 12 requested scopes, accurate actual/unknown grants and callback copy PASS');
    break integrationAudit;
  }
  if (process.argv.includes('--whatsapp-cloud-only')) {
    const dialog="document.querySelector('[role=dialog]')";
    const toggle="document.querySelector('[role=article][aria-label=WhatsApp] [aria-label=\"启用 WhatsApp 官方接入\"]')";
    const disabled=toggle+".matches(':disabled,[aria-disabled=true],[data-disabled]')";
    const enabled="document.querySelector('[role=dialog] [aria-label=\"启用 WhatsApp Cloud API\"]')";
    const click = async (name) => {
      await check(buttonByText(name)+"?.matches(':disabled,[aria-disabled=true],[data-disabled]')===false");
      await evaluate(buttonByText(name)+".click()");
    };
    const sendButtons="[...document.querySelectorAll('[role=dialog] button')].filter(b=>b.textContent.trim()==='测试发送'&&!b.disabled)";
    const verifyLayout = async () => {
      for (const width of [1440,960,640,390,320]) {
        await call('Emulation.setDeviceMetricsOverride',{width,height:740,deviceScaleFactor:1,mobile:false});
        await check(dialog+".clientWidth<=innerWidth+1 && ["+dialog+","+dialog+".querySelector('.business-dialog')].every(b=>b.scrollWidth<=b.clientWidth+2)");
      }
    };
    await call('Page.navigate', {url:base+'/app/settings/chat'});
    await check(toggle+"?.getAttribute('aria-checked')==='false' && "+disabled);
    await evaluate("window.cloudPeer=new BroadcastChannel('getrich-query-sync');cloudPeer.onmessage=({data})=>{if(data.key?.[0]==='social' && data.key[1]==='connections') window.directorySignal=data}");
    await open('WhatsApp');
    await check("!!window.finishCloudRead");
    await check(dialog+".querySelectorAll('[data-slot=skeleton]').length>=7 && "+dialog+".textContent.includes('回调地址')");
    await evaluate('window.finishCloudRead()');
    await check("document.querySelector('#waWabaId')?.value===''");
    await verifyLayout();
    assert.equal(await evaluate("/zernio/i.test(document.body.innerText)"),false);
    for(const [id,value] of [
      ['waWabaId','100200300'],['waPhoneId','400500600'],['waTestRecipient','12025550198'],
      ['waAccessToken','synthetic-cloud-token'],['waAppSecret','synthetic-cloud-secret'],['waVerifyToken','synthetic-cloud-verify']
    ]) await enter('#'+id,value);
    await enter('#waWabaId','1'.repeat(33));
    await check(buttonByText('保存配置')+".disabled");
    await enter('#waWabaId','100200300');
    if(await evaluate(enabled+".getAttribute('aria-checked')==='false'")) await evaluate(enabled+'.click()');
    await click('保存配置');
    await check("!"+dialog+" && cloud.verified && !cloud.connected && !"+disabled+" && "+toggle+".getAttribute('aria-checked')==='true' && "+toggle+".closest('[role=article]').textContent.includes('待验签')");
    assert.equal(await evaluate("JSON.stringify([localStorage,sessionStorage]).includes('synthetic-cloud-')"),false);
    for (const on of [false,true]) {
      await evaluate(toggle+".click()");
      await check("cloud.enabled==="+on+" && !"+disabled+" && "+toggle+".getAttribute('aria-checked')==='"+on+"'");
      assert.equal(await evaluate("cloud.hasCredentials && cloud.phoneId==='400500600'"),true);
    }
    await check("!!window.directorySignal");
    await evaluate('cloud.connected=true;cloudPeer.postMessage(directorySignal)');
    await check(toggle+".closest('[role=article]').textContent.includes('已连接')");
    await open('WhatsApp');
    await check("document.querySelector('#waPhoneId')?.value==='400500600' && ['waAccessToken','waAppSecret','waVerifyToken'].every(id=>document.getElementById(id).value==='')");
    const verifyCount="cloudOps.filter(op=>op==='POST verify').length";
    await evaluate("window.cloudVerifyError='whatsapp_unavailable'");
    await click('刷新状态');
    await check(verifyCount+"===1 && "+dialog+".querySelector('[role=alert]')?.textContent.includes('暂时无法验证')");
    assert.equal(await evaluate("cloud.verified && "+toggle+".closest('[role=article]').textContent.includes('已连接')"),true);
    await evaluate('window.cloudVerifyError=null');
    await click('刷新状态');
    await check(verifyCount+"===2 && !"+dialog+".querySelector('[role=alert]')");
    await click('消息模板');
    await check(dialog+".textContent.includes('delivery_update') && "+dialog+".textContent.includes('INCORRECT_CATEGORY') && "+dialog+".textContent.includes('media_example')");
    await check("['已批准','已拒绝','此格式仅支持查看'].every(label=>"+dialog+".textContent.includes(label))");
    assert.equal(await evaluate(sendButtons+".length"),1);
    await click('下一页');
    await check(dialog+".textContent.includes('delivery_reminder') && "+dialog+".textContent.includes('审核中') && cloudPages.at(-1)==='fixture-page-2'");
    assert.equal(await evaluate(sendButtons+".length"),0);
    const beforeCancel=await evaluate("cloudPages.length");
    await click('新建模板');
    await click('返回列表');
    await check(dialog+".textContent.includes('delivery_reminder')");
    assert.equal(await evaluate('cloudPages.length'),beforeCancel,'cancelling creation should preserve current page and not reload');
    await click('刷新列表');
    await check("cloudPages.at(-1)===null && "+sendButtons+".length===1");
    await evaluate(sendButtons+"[0].click()");
    await check("!!document.querySelector('#waTemplateValue1')");
    await check(buttonByText('确认发送')+".disabled");
    await enter('#waTemplateValue1','1234');
    await check(dialog+".textContent.includes('Order 1234 is ready for pickup.') && "+dialog+".textContent.includes('+12025550198')");
    assert.equal(await evaluate('cloudSends.length'),0);
    await click('确认发送');
    await check("cloudSends.length===1 && "+dialog+".textContent.includes('平台已接受')");
    await click('新建模板');
    await check("!!document.querySelector('#waTemplateName')");
    await enter('#waTemplateName','order_confirmed');
    await enter('#waTemplateLanguage','en_US');
    await enter('#waTemplateBody','Order {{2}} was confirmed.');
    await check(buttonByText('提交审核')+".disabled");
    await enter('#waTemplateBody','Order {{1}} was confirmed.');
    await check("!!document.querySelector('#waTemplateExample1')");
    await enter('#waTemplateExample1','1234');
    await check(dialog+".textContent.includes('Order 1234 was confirmed.')");
    await verifyLayout();
    await click('提交审核');
    await check("cloudTemplates[0].name==='order_confirmed' && cloudTemplates[0].status==='PENDING'");
    await click('刷新列表');
    await check(dialog+".textContent.includes('order_confirmed') && "+sendButtons+".length===1");
    assert.equal(await evaluate("cloudOps.filter(action=>action==='POST templates').length"),1);
    assert.equal(await evaluate("cloudOps.filter(action=>action==='POST templates/send').length"),1);
    assert.match(await evaluate('cloudSends[0]'),/^[0-9a-f-]{36}$/i);
    for (const [state,expected,value] of [
      ['pending','平台正在审核本条消息，尚未确认发出。','1234'],
      ['sending','发送结果待确认，请核对会话。','1235'],
      ['unknown','发送结果待确认，请核对会话。','1236'],
      ['failed','发送失败','1234'],
    ]) {
      const count=await evaluate('cloudSends.length');
      await evaluate("expectedCloudValue='"+value+"';cloudDeliveryStatus='"+state+"';"+sendButtons+"[0].click()");
      await check("!!document.querySelector('#waTemplateValue1')");
      await enter('#waTemplateValue1',value);
      await click('确认发送');
      await check("cloudSends.length==="+(count+1)+" && "+dialog+".textContent.includes('"+expected+"') && !"+dialog+".textContent.includes('平台已接受')");
    }
    assert.equal(await evaluate("new Set(cloudSends).size"),5);
    const previous=await evaluate("cloudSends.slice(2,4)");
    for(const [index,label,resolution] of [
      [0,'已确认发出','user_confirmed_sent'],
      [1,'已确认未发出','user_confirmed_not_sent'],
    ]) {
      const value=String(1235+index);
      await evaluate("expectedCloudValue='"+value+"';window.cloudUnresolved="+JSON.stringify(previous[index])+";"+sendButtons+"[0].click()");
      await check("!!document.querySelector('#waTemplateValue1')");
      await enter('#waTemplateValue1',value);
      await click('核对上次发送');
      await check("!!"+buttonByText('已确认发出')+" && !!"+buttonByText('已确认未发出'));
      assert.equal(await evaluate('cloudResolutions.length'),index);
      if (index===0) {
        await evaluate('window.blockEarlyResolution=true');
        await click(label);
        await check(dialog+".querySelector('[role=alert]')?.textContent.includes('一分钟')");
        assert.equal(await evaluate('cloudResolutions.length'),0);
        await evaluate('window.blockEarlyResolution=false');
        await click('核对上次发送');
        await check("!"+dialog+".querySelector('[role=alert]') && !!"+buttonByText('已确认发出'));
      }
      await click(label);
      await check(dialog+".textContent.includes('已记录核对结果，本次未重发。') && "+sendButtons+".length===1");
      assert.deepEqual(await evaluate('cloudResolutions.at(-1)'),{requestId:previous[index],resolution});
    }
    assert.equal(await evaluate("cloudOps.filter(action=>action==='POST templates/reconcile').length"),6);
    assert.equal(await evaluate("cloudOps.filter(action=>action==='POST templates/send').length"),5);
    await evaluate("expectedCloudValue='1234';cloudTemplates.find(x=>x.id==='1001').status='PAUSED'");
    await click('刷新列表');
    await check(dialog+".textContent.includes('已暂停') && "+sendButtons+".length===0");
    await click('核对记录');
    await check("!!document.querySelector('#waTemplateValue1')");
    assert.equal(await evaluate('!!'+buttonByText('确认发送')),false);
    await enter('#waTemplateValue1','1234');
    await click('核对上次发送');
    await check(dialog+".textContent.includes('没有待核对记录')");
    assert.equal(await evaluate('cloudSends.length'),5);
    await click('返回列表');
    await evaluate("cloudTemplates.find(x=>x.id==='1001').status='APPROVED';window.loseCloudResponse=true");
    await click('刷新列表');
    await check(sendButtons+".length===1");
    await evaluate(sendButtons+"[0].click()");
    await check("!!document.querySelector('#waTemplateValue1')");
    await enter('#waTemplateValue1','1234');
    await click('确认发送');
    await check("!!window.acceptedButLost && "+dialog+".querySelector('[role=alert]')?.textContent.includes('发送结果未确认')");
    await enter('#waTemplateValue1','changed');
    await enter('#waTemplateValue1','1234');
    await click('核对上次发送');
    await check(dialog+".textContent.includes('平台已接受') && !"+buttonByText('确认发送'));
    assert.equal(await evaluate('cloudSends.length'),6,'editing and restoring parameters must retain a lost response ID for reconciliation');
    await evaluate("cloudTemplates.find(x=>x.id==='1001').status='PAUSED';window.loseCloudResponse=false;window.acceptedButLost=null");
    await evaluate("cloudTemplates.unshift({id:'1010',name:'hello_world',language:'en_US',category:'UTILITY',status:'APPROVED',body:'Hello World',reason:null,parameters:0})");
    await click('刷新列表');
    await check(dialog+".textContent.includes('hello_world') && "+sendButtons+".length===1");
    await evaluate(sendButtons+"[0].click()");
    for (const [code,prompt] of [
      ['whatsapp_recipient_not_allowed','添加并验证测试接收号码'],
      ['whatsapp_template_parameters','核对模板参数的数量和格式。替换参数后正文最多 1024 字'],
      ['whatsapp_rate_limited','请求过于频繁'],
      ['whatsapp_unconfirmed','发送结果未确认'],
    ]) {
      await evaluate('window.cloudTestError='+JSON.stringify(code));
      await click('确认发送');
      await check(dialog+".querySelector('[role=alert]')?.textContent.includes("+JSON.stringify(prompt)+")");
      assert.equal(await evaluate(dialog+".innerText.includes('平台已接受')"),false);
      if(code==='whatsapp_recipient_not_allowed'){
        await click('核对上次发送');
        await check(dialog+".textContent.includes('上次提交已被拒绝')");
        assert.equal(await evaluate('cloudTestAttempts.length'),1);
      }
    }
    assert.equal(await evaluate('new Set(cloudTestAttempts).size'),4,'retry after a definite refusal requires a fresh request ID');
    await click('返回列表');
    await check(sendButtons+".length===1");
    await click('官方接入');
    await click('消息模板');
    await check(sendButtons+".length===1");
    await evaluate(sendButtons+"[0].click()");
    await click('核对上次发送');
    await check(dialog+".textContent.includes('不能确认是否发出')");
    await click('确认发送');
    await check('cloudTestAttempts.length===5');
    assert.equal(await evaluate('cloudTestAttempts[3]===cloudTestAttempts[4]'),true,'ambiguous retries must retain their request ID');
    await evaluate("cloudTestStatuses[cloudTestAttempts.at(-1)]='accepted';window.cloudTestError=null");
    await click('核对上次发送');
    await check(dialog+".textContent.includes('平台已接受') && !"+buttonByText('确认发送'));
    assert.equal(await evaluate('cloudTestAttempts.length'),5,'looking up an accepted send must not resend it');
    await evaluate(sendButtons+"[0].click();window.cloudTestError='whatsapp_unconfirmed'");
    await click('确认发送');
    await check("cloudTestAttempts.length===6 && "+dialog+".querySelector('[role=alert]')?.textContent.includes('发送结果未确认')");
    assert.notEqual(await evaluate('cloudTestAttempts[5]'),await evaluate('cloudTestAttempts[4]'),'a fresh send after reconciliation must use a new ID');
    await evaluate("cloudTestStatuses[cloudTestAttempts.at(-1)]='resolved';window.cloudTestError=null");
    await click('核对上次发送');
    await check(dialog+".textContent.includes('已经人工核对') && !"+dialog+".textContent.includes('平台已接受')");
    assert.equal(await evaluate('cloudTestAttempts.length'),6);
    await click('官方接入');
    await enter('#waTestRecipient','12025550102');
    await evaluate("cloud.revision=crypto.randomUUID();cloud.verified=false;cloud.testRecipient='12025550103'");
    const configReads=await evaluate("cloudOps.filter(op=>op==='GET configuration').length");
    await click('保存配置');
    await check("cloudOps.filter(op=>op==='GET configuration').length>"+configReads+" && "+dialog+".querySelector('[role=alert]')?.textContent.includes('配置已')");
    await click('关闭');
    await check("!"+dialog+" && "+toggle+".closest('[role=article]').textContent.includes('请更新令牌')");
    await open('WhatsApp');
    await check("document.querySelector('#waTestRecipient')?.value==='12025550103'");
    await check(buttonByText('消息模板')+".matches(':disabled,[aria-disabled=true],[data-disabled]')");
    await evaluate("cloud.verified=true;cloud.connected=true;cloud.revision=crypto.randomUUID()");
    await click('刷新状态');
    await check(toggle+".closest('[role=article]').textContent.includes('已连接')");
    assert.equal(await evaluate(verifyCount),2,'unverified credentials should only refresh local state');
    await evaluate("window.cloudVerifyError='whatsapp_token_invalid'");
    await click('刷新状态');
    await check(verifyCount+"===3 && "+dialog+".querySelector('[role=alert]')?.textContent.includes('访问令牌已失效') && "+toggle+".closest('[role=article]').textContent.includes('请更新令牌')");
    await check(buttonByText('消息模板')+".matches(':disabled,[aria-disabled=true],[data-disabled]')");
    await evaluate("cloud.verified=true;cloud.connected=true;cloud.revision=crypto.randomUUID();window.cloudVerifyError='whatsapp_phone_missing'");
    await click('刷新状态');
    await check(toggle+".closest('[role=article]').textContent.includes('已连接')");
    const readsBeforeMissing=await evaluate("cloudOps.filter(op=>op==='GET configuration').length");
    await click('刷新状态');
    await check(verifyCount+"===4 && "+dialog+".querySelector('[role=alert]')?.textContent.includes('当前授权下未找到该号码') && "+toggle+".closest('[role=article]').textContent.includes('请更新令牌或核对号码')");
    assert.ok(await evaluate("cloudOps.filter(op=>op==='GET configuration').length")>readsBeforeMissing,'missing phone should refresh local state');
    await check(buttonByText('消息模板')+".matches(':disabled,[aria-disabled=true],[data-disabled]')");
    await click('断开接入');
    await check(dialog+".textContent.includes('保留历史会话') && cloud.hasCredentials");
    await click('取消断开');
    await check("cloud.enabled && cloud.hasCredentials && !"+buttonByText('确认断开'));
    await click('断开接入');
    await click('确认断开');
    await check("!"+dialog+" && !cloud.enabled && !cloud.hasCredentials && "+disabled+" && "+toggle+".getAttribute('aria-checked')==='false'");
    if (process.argv.includes('--desktop')) {
      assert.deepEqual(await evaluate('cloudBridge'),await evaluate('cloudOps'));
      console.log('WhatsApp Cloud: all configuration and template calls used the simulated Tauri bridge PASS');
    }
    console.log('WhatsApp Cloud: configuration, pause/resume, template paging, review, creation, confirmed sends, receipts, reconciliation without re-sending, conflict, disconnection and narrow layout PASS');
    break integrationAudit;
  }
  if (process.argv.includes('--official-channels-only')) {
    const card = (name) => "document.querySelector('[role=article][aria-label=\""+name+"\"]')";
    const dialog = "document.querySelector('[role=dialog]')";
    const close = async () => {
      await evaluate(dialog+".querySelector('[aria-label=关闭]').click()");
      await check('!'+dialog);
    };
    const hidden = async () => {
      assert.equal(await evaluate("!!document.querySelector('[data-integration-provider=zernio],[aria-label*=zernio i],[href*=\"service=zernio\" i]') || /zernio/i.test(document.body.innerText)"), false);
    };
    const scenario = async (name) => {
      await evaluate("sessionStorage.setItem('channel-scenario','"+name+"')");
      await navigateDocument(call, evaluate, base+'/app/settings/chat');
      await check(card('Threads')+"?.textContent.includes('@fixture_threads')");
      await hidden();
    };
    await call('Page.navigate',{url:base+'/app/settings/connections?category=social&service=zernio'});
    await check("!!"+card('微信 Bot')+" && !location.search.includes('service=') && !"+dialog);
    await hidden();
    await scenario('instagram-pending');
    await check(card('Instagram')+".textContent.includes('已授权，可读取') && "+card('Instagram')+".textContent.includes('实时接收待验证')");
    await open('Instagram');
    await check(dialog+"?.textContent.includes('已授权，可读取 · 实时接收待验证')");
    await close();
    await scenario('live');
    const ig = card('Instagram');
    const fb = card('Facebook');
    const enabled = (node,on) => node+".querySelector('[role=switch]')?.getAttribute('aria-checked')==='"+on+"'";
    await check(enabled(ig,true)+' && '+enabled(fb,true));
    await check("['Instagram','Facebook','WhatsApp','微信','Threads'].every(name=>document.querySelector('[role=article][aria-label=\"'+name+'\"] img')?.naturalWidth>0)");
    for (const width of [1440,960,640,390,320]) {
      await call('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile:false});
      await check(`document.documentElement.scrollWidth<=${width}+1 && document.querySelectorAll('[data-integration-provider]').length===6 &&
        [...document.querySelectorAll('[data-integration-provider]')].every((node,index,grid)=>{
          const box=node.getBoundingClientRect();
          const toggle=node.querySelector('[role=switch]').getBoundingClientRect();
          const prev=grid[index-1];
          return box.width>0 && box.left>=-1 && box.right<=innerWidth+1 && node.scrollWidth<=node.clientWidth+1 &&
            toggle.width>0 && toggle.left>=box.left && toggle.right<=box.right &&
            (!prev || prev.getBoundingClientRect().top!==box.top ||
             (Math.abs(prev.getBoundingClientRect().width-box.width)<1 && Math.abs(prev.querySelector('[role=switch]').getBoundingClientRect().top-toggle.top)<1));
        })`);
    }
    await open('Instagram');
    await check("document.querySelector('#metaConfigId')?.value==='12345678'");
    await hidden();
    await evaluate("meta.instagram.enabled=false;meta.instagram.revision=crypto.randomUUID();document.querySelector('[aria-label=刷新官方接入状态]').click()");
    await check(dialog+".textContent.includes('已暂停，保留授权')");
    await close();
    await check(enabled(ig,false)+" && "+ig+".textContent.includes('已保留官方账号授权')");
    await evaluate("window.ops=[];window.peer=new BroadcastChannel('getrich-query-sync');peer.onmessage=({data})=>ops.push(data)");
    await evaluate(ig+".querySelector('[role=switch]').click()");
    await check(enabled(ig,true)+" && meta.instagram.enabled");
    await check("ops.some(o=>o.key?.[0]==='integrations' && o.key[3]==='meta-instagram')");
    // The browser's per-window cache generation can differ even for the same workspace.
    await open('Instagram');
    await check("document.querySelector('#metaConfigId')?.value==='12345678'");
    await evaluate(`window.remote=ops.find(o=>o.key?.[3]==='meta-instagram');
      window.sourceScope=JSON.parse(remote.key[2]);
      window.notifyProvider=(provider,scope)=>peer.postMessage({...remote,key:['integrations','provider',JSON.stringify([scope,sourceScope[1]+1]),provider]});
      meta.instagram.enabled=false;meta.instagram.revision=crypto.randomUUID();
      threads.username='peer_threads';threads.revision=crypto.randomUUID();
      notifyProvider('meta-threads','other-workspace');
      notifyProvider('meta-instagram',sourceScope[0]);`);
    await check(enabled(ig,false));
    await check(dialog+".textContent.includes('已暂停，保留授权')");
    assert.equal(await evaluate(card('Threads')+".textContent.includes('@fixture_threads')"),true);
    await evaluate("notifyProvider('meta-threads',sourceScope[0])");
    await check(card('Threads')+".textContent.includes('@peer_threads')");
    await close();
    await open('Facebook');
    await check("document.querySelector('#metaAppId')?.value==='1234567890'");
    await hidden();
    await evaluate("meta.facebook.enabled=false;meta.facebook.revision=crypto.randomUUID();window.failNextMetaSave=true;"+dialog+".querySelector('[role=switch][aria-label^=\"启用 Facebook\"]').click()");
    await check("!"+saveButton+".disabled");
    await evaluate(saveButton+".click()");
    await check(dialog+".textContent.includes('配置已在其他窗口更新')");
    await close();
    await check(enabled(fb,false));
    await open('Threads');
    await check("document.querySelector('#threadsAppId')?.value==='9876543210' && "+dialog+".textContent.includes('threads_basic')");
    await hidden();
    await close();
    await scenario('partial-meta');
    await check(ig+".textContent.includes('已启用') && "+ig+".textContent.includes('1 个账号可用') && "+fb+".textContent.includes('读取失败')");
    await scenario('legacy-only');
    await check(fb+".textContent.includes('尚未授权') && document.body.innerText.includes('保留原接入方式')");
    await hidden();
    await evaluate("sessionStorage.setItem('channel-scenario','viewer')");
    await navigateDocument(call, evaluate, base+'/app/settings/chat?threads=1');
    await check(card('Threads')+"?.textContent.includes('仅管理员可配置') && document.querySelectorAll('[role=article] [role=switch]:is(:disabled,[aria-disabled=true],[data-disabled])').length===6");
    assert.equal(await evaluate("!!document.querySelector('[role=dialog]') || !!threadsRequests.length || !!cloudOps.length"),false);
    await hidden();
    console.log('Official channels: hidden legacy links and controls, preserved old connections, six cards, independent status, dialog refresh and conflicts PASS');
    break integrationAudit;
  }
  if (process.argv.includes('--threads-only')) {
    await call('Page.navigate', {url:base+'/app/settings/chat?threads=1&meta=denied'});
    const group = "document.querySelector('[role=dialog]')";
    const card = "document.querySelector('[role=article][aria-label=Threads]')";
    const toggle = card+".querySelector('[role=switch][aria-label=\"启用 Threads\"]')";
    const action = (label) => "[..."+group+".querySelectorAll('button')].find(b=>b.textContent.trim()==="+JSON.stringify(label)+")";
    const click = async (label) => {
      await check(action(label)+"?.disabled===false");
      await evaluate(action(label)+".click()");
    };
    await check("!!window.releaseThreads && !!"+group);
    assert.equal(await evaluate(group+".textContent.includes('连接配置') && "+group+".querySelectorAll('.integration-form-row').length===3"),true,'preserve the Threads settings grid while loading');
    await evaluate('window.releaseThreads()');
    await check("document.querySelector('#threadsAppId')?.value==='9876543210' && !location.search");
    assert.equal(await evaluate(group+".querySelector('time')?.dateTime===new Date(threads.expiresAtMs).toISOString()"),true);
    await check(group+".textContent.includes('已取消 Threads 授权') && "+group+".textContent.includes('@fixture_threads')");
    assert.equal(await evaluate("document.querySelector('#threadsSecret').value"),'');
    assert.equal(await evaluate("document.querySelector('#threadsCallback').value===window.threads.callbackUrl"),true);
    await check(group+".textContent.includes('threads_basic')");
    for (const width of [1440,960,640,390,320]) {
      await call('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile:false});
      await wait(120);
      assert.equal(await evaluate(group+".scrollWidth<="+group+".clientWidth+2"),true);
      assert.equal(await evaluate(group+".querySelector('.business-dialog').scrollWidth<="+group+".querySelector('.business-dialog').clientWidth+2"),true);
    }
    await click('检查授权');
    await check(group+".textContent.includes('@verified_threads')");
    await evaluate("window.threads.revision=crypto.randomUUID()");
    await click('检查授权');
    await check(group+".textContent.includes('配置已变更') && !document.querySelector('#threadsSecret')");
    await click('关闭');
    await check("!"+group);
    await open('Threads');
    await check("document.querySelector('#threadsAppId')?.value==='9876543210'");
    await click('断开 Threads');
    assert.equal(await evaluate("window.threadsRequests.includes('PUT configuration')"),false);
    await check("!!"+action('确认断开'));
    // A second administrator replaces the account while the dialog is confirming the previous one.
    await evaluate("threads.revision=crypto.randomUUID();threads.username='new_fixture';window.dispatchEvent(new Event('visibilitychange'))");
    await check(group+".textContent.includes('@new_fixture') && !"+action('确认断开'));
    assert.equal(await evaluate("window.threadsRequests.includes('PUT configuration')"),false);
    await click('断开 Threads');
    await click('确认断开');
    await check("!window.threads.username && !window.threads.enabled && window.threads.hasAppSecret");
    await enter('#threadsAppId','9876543211');
    await check(action('保存配置')+".disabled");
    await enter('#threadsSecret','fixture-replacement');
    await evaluate("document.querySelector('[aria-label=\"启用 Threads 官方接入\"]').click()");
    await click('保存配置');
    await check("window.threads.enabled && window.threads.appId==='9876543211' && document.querySelector('#threadsSecret').value===''");
    assert.equal(await evaluate("JSON.stringify([localStorage,sessionStorage]).includes('fixture-replacement')"),false);
    // A foreign authorize URL must never navigate away, even after a valid save.
    await click('连接 Threads');
    await check(group+".querySelector('[role=alert]') && window.threadsRequests.at(-1)==='GET start'");
    assert.equal(await evaluate("window.metaWrites.length"),0);
    assert.equal(await evaluate("window.threadsRequests.filter(x=>x==='PUT configuration').length"),2);
    await click('关闭');
    await check("!"+group+" && "+card+".textContent.includes('尚未授权')");
    await navigateDocument(call,evaluate,base+'/app/settings/chat');
    await check(card+"?.textContent.includes('@fixture_threads') && !"+toggle+".disabled");
    for (const width of [960,640,390,320]) {
      await call('Emulation.setDeviceMetricsOverride',{width,height:592,deviceScaleFactor:1,mobile:false});
      await check(card+".scrollWidth<="+card+".clientWidth+1 && "+toggle+".getBoundingClientRect().right<="+card+".getBoundingClientRect().right+1");
    }
    await evaluate("window.threads.revision=crypto.randomUUID();"+toggle+".click()");
    await check("document.body.innerText.includes('无法更新 Threads 状态') && !"+toggle+".disabled");
    assert.equal(await evaluate("threads.enabled"),true);
    for (const next of [false,true]) {
      await evaluate(toggle+".click()");
      await check(toggle+".getAttribute('aria-checked')==='"+next+"' && !"+toggle+".disabled && threads.enabled==="+next);
      assert.equal(await evaluate("threads.username==='fixture_threads' && threads.hasAppSecret"),true);
      await check(card+".textContent.includes('"+(next?'已授权':'已暂停')+"')");
    }
    assert.equal(await evaluate("threadsRequests.filter(x=>x==='PUT configuration').length"),3);
    await open('Threads');
    await evaluate("threads.needsReauthorization=true;threads.revision=crypto.randomUUID();document.querySelector('[aria-label=\"刷新 Threads 授权状态\"]').click()");
    await check(group+".textContent.includes('授权已失效') && "+card+".textContent.includes('需要重新授权')");
    assert.equal(await evaluate("threadsRequests.at(-1)"),'GET configuration');
    for (const [key,text] of [
      ['threads_code_exchange_failed','Threads 授权码交换失败'],
      ['threads_long_token_failed','Threads 长效令牌交换失败'],
      ['threads_profile_failed','未能核对 Threads 账号身份'],
    ]) {
      await navigateDocument(call,evaluate,base+'/app/settings/chat?threads=1&meta='+key);
      await check("!location.search && "+group+"?.textContent.includes('"+text+"')");
    }
    console.log('Threads callback, masked credentials, renewal check, guarded disconnect, grant isolation and responsive layout PASS');
    break integrationAudit;
  }
  if (process.argv.includes('--channels-only') || process.argv.includes('--meta-scope-only')) {
    await call('Page.navigate', {url:base+'/app/settings/chat'});
    const card = (provider) => '[role=article][aria-label="'+provider+'"]';
    const selector = (value) => 'document.querySelector('+JSON.stringify(value)+')';
    const tab = (name) => "[...document.querySelectorAll('[role=dialog] [role=tab]')].find(t=>t.textContent.trim()==="+JSON.stringify(name)+")";
    const account = selector('[aria-label="接收 Studio FB page 的会话"]');
    const close = selector('[role=dialog] [aria-label=关闭]');
    for(const provider of ['Facebook','Instagram','WhatsApp']) {
      await check("[...document.querySelectorAll("+JSON.stringify(card(provider)+" button")+")].filter(b=>b.textContent.trim()==='配置').length===1");
      assert.equal(await evaluate(selector(card(provider))+".textContent.includes('配置 Zernio')"),false);
    }
    await open('Facebook');
    await check(tab('官方 API')+"?.getAttribute('aria-selected')==='true'");
    await check("document.querySelector('#metaAppId')?.value==='1234567890'");
    await evaluate(buttonByText('权限明细')+'.click()');
    await check("document.querySelector('[role=dialog]').textContent.includes('pages_manage_metadata')");
    assert.equal(await evaluate("document.querySelector('#metaConfigId').value"),'');
    assert.equal(await evaluate("document.querySelector('#metaOAuthUrl').value===window.meta.facebook.oauthCallbackUrl"),true);
    assert.equal(await evaluate("document.querySelector('#metaVerifyToken').placeholder.includes('已保存')"),true);
    assert.deepEqual(await evaluate("window.pageSubscriptionRequests"),[]);
    await evaluate(buttonByText('检查 Page 订阅')+'.click()');
    await check("document.querySelector('[role=dialog]').textContent.includes('订阅字段不完整')");
    await evaluate(buttonByText('配置 Page 订阅')+'.click()');
    await check("!!"+buttonByText('确认配置'));
    assert.deepEqual(await evaluate("window.pageSubscriptionRequests"),['GET']);
    await evaluate(buttonByText('取消')+'.click()');
    await check("!"+buttonByText('确认配置'));
    assert.deepEqual(await evaluate("window.pageSubscriptionRequests"),['GET']);
    await evaluate(buttonByText('配置 Page 订阅')+'.click()');
    await check("!!"+buttonByText('确认配置'));
    await evaluate(buttonByText('确认配置')+'.click()');
    await check("document.querySelector('[role=dialog]').textContent.includes('账号收信仍需单独验证')");
    assert.deepEqual(await evaluate("window.pageSubscriptionRequests"),['GET','POST']);
    await evaluate(selector('[aria-label="复制 Webhook 回调地址"]')+'.click()');
    await check("window.copiedText===window.meta.facebook.webhookUrl");
    for (const width of [1440,390,320]) {
      await call('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile:false});
      await wait(150);
      const geometry=await evaluate("(()=>{const d=document.querySelector('[role=dialog]');const b=d.querySelector('.business-dialog');return {dialog:d.clientWidth,dialogScroll:d.scrollWidth,body:b.clientWidth,scroll:b.scrollWidth,viewport:innerWidth}})()");
      assert.ok(geometry.dialog<=width && geometry.dialogScroll<=geometry.dialog+2 && geometry.scroll<=geometry.body+2,JSON.stringify(geometry));
    }
    await enter('#metaAppId','1234567891');
    await enter('#metaAppSecret','synthetic-fb-secret');
    await check("!"+saveButton+".disabled");
    await check(buttonByText('重新授权')+'.disabled');
    await evaluate(tab('Zernio')+'.click()');
    await check(tab('Zernio')+"?.getAttribute('aria-selected')==='true'");
    await check("!!"+account);
    await evaluate(account+'.click()');
    await evaluate(tab('官方 API')+'.click()');
    await check("document.querySelector('#metaAppId')?.value==='1234567891'");
    await evaluate(tab('Zernio')+'.click()');
    await check(account+".getAttribute('aria-checked')==='true'");
    await evaluate(saveButton+'.click()');
    await check("window.inboxAccounts.includes('fixture-fb')");
    await check(tab('Zernio')+"?.getAttribute('aria-selected')==='true'");
    await evaluate(tab('官方 API')+'.click()');
    await check("document.querySelector('#metaAppId')?.value==='1234567891'");
    if(process.argv.includes('--meta-scope-only')) {
      // This branch deliberately needs the Vite source preview for the real cache-scope module.
      await evaluate("window.deferNextMetaSave=true;"+saveButton+".click()");
      await check("typeof window.resolveMetaSave==='function'");
      await evaluate("window.meta.facebook={...window.meta.facebook,appId:'1234567892',revision:crypto.randomUUID()}; import('/src/lib/query-client.ts').then(m=>m.setActiveCacheScope({accountEmail:'other-fixture@example.test'}))");
      await check("document.querySelector('#metaAppId')?.value==='1234567892'");
      await evaluate("window.resolveMetaSave()");
      await wait(120);
      assert.equal(await evaluate("document.querySelector('#metaAppId').value"),'1234567892');
      await evaluate(tab('Zernio')+'.click()');
      await check(tab('Zernio')+"?.getAttribute('aria-selected')==='true'");
      console.log('Meta in-flight stale response after account-scope change cannot replace current config or lock tabs PASS');
      break integrationAudit;
    }
    await evaluate("window.failNextMetaSave=true;window.meta.facebook={...window.meta.facebook,appId:'1234567893',revision:crypto.randomUUID()};"+saveButton+".click()");
    await check("document.querySelector('#metaAppId')?.value==='1234567893' && document.querySelector('[role=dialog]').textContent.includes('配置已在其他窗口更新')");
    await enter('#metaAppId','1234567894');
    await enter('#metaAppSecret','synthetic-fb-secret');
    await evaluate(saveButton+'.click()');
    await check("window.meta.facebook.appId==='1234567894' && document.querySelector('[role=dialog]').textContent.includes('配置已保存')");
    await evaluate(close+'.click()');
    await check("!document.querySelector('[role=dialog][data-open]')");
    await open('Instagram');
    await check(tab('官方 API')+"?.getAttribute('aria-selected')==='true'");
    await check("document.querySelector('#metaAppId')?.value==='1234567890'");
    await evaluate(buttonByText('权限明细')+'.click()');
    await check("document.querySelector('[role=dialog]').textContent.includes('instagram_manage_messages')");
    await check("document.querySelector('#metaConfigId')?.value==='12345678'");
    await check("document.querySelector('[role=dialog]').textContent.includes('无固定期限，可被撤销')");
    await check("document.querySelector('[role=dialog]').textContent.includes('已授予 2 项权限')");
    await check("document.querySelector('[role=dialog] .integration-scopes')?.textContent.includes('instagram_basic')");
    await check("document.querySelector('[role=dialog]').textContent.includes('开发者后台配置 Instagram Webhook')");
    assert.equal(await evaluate("document.querySelector('#metaOAuthUrl').value===window.meta.instagram.oauthCallbackUrl"),true);
    await check("document.querySelector('#metaInstagramRedirectHint')?.textContent.includes('Unified Login')");
    assert.equal(await evaluate("document.querySelector('#metaVerifyToken').placeholder.includes('已保存') && document.querySelector('#metaVerifyToken').value===''"),true);
    assert.equal(await evaluate("!!"+buttonByText('配置 Page 订阅')),false);
    const igSwitch = (text) => "[...document.querySelectorAll('[role=dialog] label')].find(l=>l.textContent.includes("+JSON.stringify(text)+")).querySelector('[role=switch]')";
    const reuse = igSwitch('同一应用密钥');
    const noExpiry = igSwitch('令牌设为');
    await enter('#metaConfigId','');
    await check(saveButton+'.disabled && '+buttonByText('重新授权')+'.disabled');
    await enter('#metaConfigId','12345679');
    await evaluate(noExpiry+'.click()');
    await check(noExpiry+".getAttribute('aria-checked')==='true'");
    await enter('#metaConfigId','12345680');
    await check(noExpiry+".getAttribute('aria-checked')==='false'");
    await evaluate(reuse+'.click()');
    await check("document.querySelector('#metaAppSecret').disabled");
    await evaluate(saveButton+'.click()');
    await check("document.querySelector('[role=dialog]').textContent.includes('请核对 Facebook 已保存的 App ID 和密钥')");
    await enter('#metaAppId','1234567894');
    await check(reuse+".getAttribute('aria-checked')==='false'");
    await evaluate(reuse+'.click()');
    await check("!"+saveButton+'.disabled');
    await evaluate(saveButton+'.click()');
    await check("window.meta.instagram.configId==='12345680' && "+reuse+".getAttribute('aria-checked')==='false'");
    assert.equal(await evaluate("window.metaWrites.at(-1).input.reuseFacebookSecret && !window.metaWrites.at(-1).input.appSecret && !window.metaWrites.at(-1).input.verifyToken"),true);
    assert.deepEqual(await evaluate("window.pageSubscriptionRequests"),['GET','POST']);
    await evaluate(close+'.click()');
    await check("!document.querySelector('[role=dialog][data-open]')");
    await open('WhatsApp');
    await check("document.querySelector('[role=dialog]').textContent.includes('Studio Business')");
    assert.equal(await evaluate("!!document.querySelector('[role=dialog] [role=tablist]')"),false);
    assert.equal(await evaluate("document.querySelector('[role=dialog]').textContent.includes('Studio FB page')"),false);
    // The provider may recover without changing the stored binding revision.
    await evaluate(`window.inboxAccounts=['fixture-fb','unavailable-fb','fixture-wa'];
      window.accountsUnavailable=true; document.querySelector('[aria-label=刷新账号列表]').click()`);
    await check("document.querySelector('[role=dialog]').textContent.includes('暂时无法读取 Zernio 账号')");
    await evaluate('window.accountsUnavailable=false;'+buttonByText('重新加载')+'.click()');
    const wa = selector('[aria-label="接收 Studio Business 的会话"]');
    await check('!!'+wa);
    assert.equal(await evaluate(wa+".getAttribute('aria-checked')"),'true','recover the saved selection without a revision change');
    assert.equal(await evaluate(saveButton+'.disabled'),true,'reloading is not an edit');
    const cleanup = buttonByText('移除不可用绑定');
    assert.equal(await evaluate('!!'+cleanup),false,'missing Facebook binding must not be removable from WhatsApp');
    await evaluate(close+'.click()');
    await check("!document.querySelector('[role=dialog]')");
    await open('Facebook');
    await evaluate(tab('Zernio')+'.click()');
    await check('!!'+cleanup);
    const reloadDirectory = (extras) => evaluate(`window.extraAccounts=${JSON.stringify(extras)};document.querySelector('[aria-label=刷新账号列表]').click()`);
    const extra = {id:'extra-fb',channel:'facebook',label:'Extra page'};
    const recovered = {id:'unavailable-fb',channel:'facebook',label:'Recovered page'};
    const extraSwitch = selector('[aria-label="接收 Extra page 的会话"]');
    const recoveredSwitch = selector('[aria-label="接收 Recovered page 的会话"]');
    await reloadDirectory([extra]);
    await check('!!'+extraSwitch);
    await evaluate(extraSwitch+'.click()');
    await check('!'+saveButton+'.disabled');
    await reloadDirectory([extra,recovered]);
    await check(recoveredSwitch+"?.getAttribute('aria-checked')==='true'");
    assert.equal(await evaluate(extraSwitch+".getAttribute('aria-checked')"), 'true');
    await reloadDirectory([]);
    await check('!'+extraSwitch+' && !'+cleanup+'?.disabled && !!'+cleanup);
    assert.equal(await evaluate(saveButton+'.disabled'), true, 'do not submit an invisible edit');
    await evaluate('window.holdBindingWrite=true;'+cleanup+'.click()');
    await check("typeof window.finishBindingWrite==='function'");
    assert.deepEqual(await evaluate('window.bindingWrites[0].accountIds'),['fixture-fb']);
    assert.equal(await evaluate(buttonByText('关闭')+'.disabled'),true);
    await evaluate("window.finishBindingWrite()");
    await check("!"+cleanup);
    assert.deepEqual(await evaluate('window.inboxAccounts.slice().sort()'),['fixture-fb','fixture-wa']);
    await evaluate(close+'.click()');
    await check("!document.querySelector('[role=dialog]')");
    await open('WhatsApp');
    await evaluate('window.finishBindingWrite=null;'+wa+'.click()');
    await check('!'+saveButton+'.disabled');
    await evaluate(saveButton+'.click()');
    await check("typeof window.finishBindingWrite==='function'");
    assert.equal(await evaluate(buttonByText('关闭')+'.disabled'),true);
    await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    assert.equal(await evaluate("!!document.querySelector('[role=dialog][data-open]')"),true);
    await evaluate("window.finishBindingWrite()");
    await check("!document.querySelector('[role=dialog]')");
    assert.deepEqual(await evaluate('window.inboxAccounts'),['fixture-fb']);
    console.log('Facebook Page check/confirm, Instagram Unified Login, same-app secret reuse, saved verify token, Zernio drafts, conflict recovery, WhatsApp, 1440/390/320 layout PASS');

    const showChannels = async (scenario) => {
      await evaluate(`sessionStorage.setItem('channel-scenario','${scenario}')`);
      await navigateDocument(call, evaluate, base+'/app/settings/chat');
    };
    const control = (provider, label) => selector(card(provider)+' [role=switch][aria-label="'+label+'"]');
    const ig = control('Instagram', '启用 Meta Instagram');
    const fb = control('Facebook', '启用 Meta Facebook');
    const zfb = control('Facebook', '启用 Zernio Facebook');
    const zwa = control('WhatsApp', '启用 Zernio WhatsApp');
    const wx = control('微信', '启用微信 Bot');
    const expectSwitch = (node, on, disabled=false) => check(
      `${node}?.getAttribute('aria-checked')==='${on}' && ${node}.matches(':disabled,[aria-disabled=true],[data-disabled]')===${disabled}`);
    const toggle = async (node, on) => {
      await expectSwitch(node, !on);
      await evaluate(node+'.click()');
      await expectSwitch(node, on);
    };
    await showChannels('live');
    for (const node of [ig,fb,zwa,wx]) await expectSwitch(node,true);
    await expectSwitch(zfb,false);
    await check(selector(card('微信'))+".textContent.includes('1 / 1 个账号可用')");
    for (const width of [960,640,390,320]) {
      await call('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile:false});
      await check(`document.documentElement.scrollWidth<=${width}+1 && [${[ig,fb,zfb,zwa,wx].join(',')}].every(node=>{
        const outer=node.closest('[role=article]'), rect=outer.getBoundingClientRect(), el=node.getBoundingClientRect();
        return el.width>0 && el.left>=rect.left-1 && el.right<=rect.right+1 && outer.scrollWidth<=outer.clientWidth+1;
      })`);
    }
    // Another client paused Instagram. A rejected stale write must refetch its revision.
    const revision = await evaluate('meta.instagram.enabled=false;meta.instagram.revision=crypto.randomUUID()');
    await evaluate(ig+'.click()');
    await check("metaWrites.length===1 && document.body.innerText.includes('无法更新 Meta Instagram 状态')");
    await toggle(ig,true);
    assert.deepEqual(await evaluate('metaWrites.at(-1)'),{provider:'instagram',input:{enabled:true,expectedRevision:revision}});
    await toggle(ig,false);
    assert.equal(await evaluate("meta.instagram.hasAccessToken && meta.instagram.configId==='12345678' && meta.instagram.grants.length===1"),true);
    await toggle(fb,false);
    await expectSwitch(zfb,false);
    await evaluate('window.inboxRevision=crypto.randomUUID();'+zfb+'.click()');
    await check("document.body.innerText.includes('无法更新 Facebook 渠道状态')");
    assert.equal(await evaluate('channelSettings.facebook.enabled'),false);
    await toggle(zfb,true);
    await expectSwitch(fb,false);
    assert.equal(await evaluate('!meta.facebook.enabled && meta.facebook.hasAccessToken && channelSettings.facebook.enabled'),true);
    await toggle(zwa,false);
    const botRevision = await evaluate('wechatBot.revision');
    await toggle(wx,false);
    assert.deepEqual(await evaluate("integrationRequests.filter(x=>x.providerId==='wechat-bot')"),
      [{method:'PATCH',providerId:'wechat-bot',input:{enabled:false,revision:botRevision}}]);
    assert.equal(await evaluate('wechatBot.accounts[0].enabled'),true);
    await navigateDocument(call,evaluate);
    await expectSwitch(zfb,true);
    for (const node of [ig,fb,zwa,wx]) await toggle(node,true);
    await check(selector(card('微信'))+".textContent.includes('1 / 1 个账号可用')");
    await open('Instagram');
    await toggle(selector('[role=dialog] [role=switch][aria-label^="启用 Instagram"]'),false);
    await check('!'+saveButton+'.disabled');
    await evaluate(saveButton+'.click()');
    await check("document.querySelector('[role=dialog]').textContent.includes('已暂停，保留授权')");
    await evaluate(close+'.click()');
    await check("!document.querySelector('[role=dialog]')");
    await toggle(ig,true);
    await showChannels('peer');
    await evaluate("window.ops=[];window.peer=new BroadcastChannel('getrich-query-sync');peer.onmessage=({data})=>ops.push(data)");
    await toggle(zwa,false);
    await check("ops.some(o=>o.key?.[0]==='social' && o.key[1]==='config')");
    await evaluate("channelSettings.whatsapp.enabled=true; inboxRevision=crypto.randomUUID();peer.postMessage(ops.find(o=>o.key?.[1]==='config'))");
    await expectSwitch(zwa,true);
    await toggle(zwa,false);
    for (const bound of [false,true]) {
      await open('WhatsApp');
      await check(wa+"?.getAttribute('aria-checked')==='"+!bound+"'");
      await evaluate(wa+'.click()');
      await check('!'+saveButton+'.disabled');
      await evaluate(saveButton+'.click()');
      await check("!document.querySelector('[role=dialog]') && inboxAccounts.includes('fixture-wa')==="+bound);
      await expectSwitch(zwa,false);
      assert.equal(await evaluate('inboxBound || channelSettings.whatsapp.enabled'),false);
    }
    await showChannels('orphan');
    await expectSwitch(zwa,true);
    await check(selector(card('WhatsApp'))+".textContent.includes('绑定异常')");
    await open('WhatsApp');
    await check("document.querySelector('[role=dialog]')?.textContent.includes('存在 1 个已不可用的绑定账号')");
    await showChannels('retired');
    await expectSwitch(zwa,true);
    await evaluate(zwa+'.click()');
    await expectSwitch(zwa,false,true);
    await showChannels('paused');
    await expectSwitch(zwa,false,true);
    assert.equal(await evaluate('channelSettings.whatsapp.enabled'),true);
    await check(selector(card('微信'))+".textContent.includes('在集成中扫码绑定')");
    await expectSwitch(wx,false,true);
    await check(selector(card('Instagram'))+".textContent.includes('尚未授权')");
    await check(selector(card('Facebook'))+".textContent.includes('Meta：权限不足')");
    await open('Instagram');
    await check("document.querySelector('[role=dialog]')?.textContent.includes('未保存账号授权')");
    await showChannels('expired');
    await check(selector(card('Instagram'))+".textContent.includes('授权不可用')");
    await open('Instagram');
    await check("document.querySelector('[role=dialog]')?.textContent.includes('已保存的授权不可用，请重新授权')");
    await showChannels('partial');
    await expectSwitch(zfb,false);
    await check(fb+'===null');
    await check(selector(card('Instagram'))+".textContent.includes('权限不足')");
    await showChannels('empty');
    await check(selector(card('Instagram'))+".textContent.includes('未配置')");
    await expectSwitch(ig,false,true);
    for (const [key,text] of [
      ['instagram_code_exchange_failed','Instagram 授权码交换失败'],
      ['facebook_code_exchange_failed','Facebook 授权码交换失败'],
      ['facebook_long_token_failed','Facebook 短期令牌换取长期令牌失败'],
    ]) {
      await navigateDocument(call,evaluate,base+'/app/settings/chat?meta='+key);
      await check(`!location.search.includes('meta=') && document.body.innerText.includes('${text}')`);
    }
    console.log('Channel switches: Meta, Zernio, WeChat, conflict, reload, service pause, permissions, OAuth stages and narrow layout PASS');
    break integrationAudit;
  }
  if (process.argv.includes('--amazon-only')) {
    await call('Page.navigate', {url:base+'/app/settings/connections?category=commerce&service=amazon-sp-api'});
    await check("document.querySelector('#sp-client-id')?.value==='fixture-lwa-client'");
    await check("document.querySelector('[role=dialog]').textContent.includes('United States') && document.querySelector('[role=dialog]').textContent.includes('Canada')");
    const choose = async (id,label) => {
      await evaluate("document.querySelector("+JSON.stringify('#'+id)+").click()");
      const option="[...document.querySelectorAll('[role=option]')].find(x=>x.textContent.includes("+JSON.stringify(label)+"))";
      await check('!!'+option);
      await evaluate(option+'.click()');
    };
    const tab = (label) => `[...document.querySelectorAll('[role=dialog] [role=tab]')].find(el=>el.textContent.startsWith(${JSON.stringify(label)}))`;
    const click = async (selector) => {
      await check('!!'+selector+' && !'+selector+'.disabled');
      await evaluate(selector+'.click()');
    };
    const select = async (label) => {
      await click(tab(label));
      await check(tab(label)+".getAttribute('aria-selected')==='true'");
    };
    const close = async () => {
      await click(buttonByText('关闭'));
      await check("!document.querySelector('[role=dialog][data-open]')");
    };
    const save = async () => {
      const revision=await evaluate("window.amazonSp.revision");
      await click(saveButton);
      await check("window.amazonSp.revision!=="+JSON.stringify(revision)+" && document.querySelector('#sp-refresh-token')?.value==='' && !"+saveButton+".disabled");
    };
    const snapshot = async (name) => {
      if (!process.env.GETRICH_SP_PREVIEW) return;
      await check("!document.body.innerText.includes('Amazon SP-API 配置已保存。')");
      await evaluate('document.fonts.ready.then(()=>true)');
      await evaluate('Promise.all(document.querySelector("[role=dialog]").getAnimations({subtree:true}).filter(a=>a.effect.getTiming().iterations!==Infinity).map(a=>a.finished.catch(()=>{}))).then(()=>true)');
      const clip = await evaluate(`(() => {
        const {x,y,width,height}=document.querySelector('[role=dialog]').getBoundingClientRect();
        return {x:x-8,y:y-8,width:width+16,height:height+16,scale:1};
      })()`);
      const { data } = await call('Page.captureScreenshot',{format:'png',clip});
      const {writeFile} = await import('node:fs/promises');
      await writeFile(process.env.GETRICH_SP_PREVIEW+'/'+name+'.png', Buffer.from(data,'base64'));
    };
    await select('欧洲 fixture');
    await check("document.querySelector('[role=dialog]').textContent.includes('Germany') && !document.querySelector('[role=dialog]').textContent.includes('United States')");
    assert.equal(await evaluate("document.querySelector('#sp-refresh-token').value"),'');
    await click(buttonByText('新增授权'));
    await check(saveButton+'.disabled');
    await enter('#sp-authorization-name','日本 fixture');
    await choose('sp-region','远东');
    await enter('#sp-refresh-token','synthetic-jp-token');
    const verify=buttonByText('验证连接');
    await click(verify);
    await check("document.querySelector('[role=dialog]').textContent.includes('Japan')");
    await save();
    await check("window.amazonSp.authorizations.length===3");
    assert.deepEqual(await evaluate('window.amazonWrites'),[
      {kind:'test',authorizationId:null,newAuthorization:true,region:'fe',hasToken:true,hasSecret:false},
      {kind:'save',authorizationId:null,newAuthorization:true,region:'fe',hasToken:true,hasSecret:false,name:'日本 fixture'},
    ]);
    await close();
    await evaluate("window.amazonSp={configured:false,enabled:false,hasClientSecret:false,hasRefreshToken:false,authorizations:[],region:'na',marketplaces:[],health:'not_connected',revision:null}");
    await open('Amazon SP-API');
    await check("document.querySelectorAll('[role=dialog] [role=tab]').length===4");
    await snapshot('amazon-sp-empty');
    await enter('#sp-client-id','amzn1.application-oa2-client.demo');
    await enter('#sp-client-secret','synthetic-secret');
    const grants=[['北美','na','United States'],['欧洲 / 中东','eu','Germany'],['日本','jp','Japan'],['澳大利亚','au','Australia']];
    for (const [label,preset,market] of grants) {
      await select(label);
      await check(saveButton+'.disabled');
      await enter('#sp-seller','SELLER-'+preset.toUpperCase());
      await enter('#sp-refresh-token','synthetic-'+preset+'-token');
      await check("!"+tab(label)+".textContent.includes('已验证')");
      await click(verify);
      await check("document.querySelector('#sp-marketplace').textContent.includes("+JSON.stringify(market)+")");
      await save();
      await check(tab(label)+".textContent.includes('已验证')");
    }
    const original=await evaluate('window.amazonSp.authorizations');
    assert.deepEqual(original.map(a=>a.preset),['na','eu','jp','au']);
    assert.equal(new Set(original.map(a=>a.id)).size,4);
    assert.equal(await evaluate('window.amazonSp.defaultAuthorizationId'),original[0].id);
    await select('日本');
    await click("document.querySelector('[role=dialog] [role=checkbox]')");
    await enter('#sp-authorization-name','日本直营店');
    await save();
    assert.equal(await evaluate('window.amazonSp.defaultAuthorizationId'),original[2].id);
    assert.deepEqual(await evaluate('window.amazonSp.authorizations[3]'),original[3]);
    await close();
    await open('Amazon SP-API');
    await check("document.querySelector('#sp-authorization-name')?.value==='日本直营店'");
    await check("document.querySelector('#sp-client-id').disabled");
    await check("document.querySelector('#sp-seller').value==='SELLER-JP'");
    await click(`document.querySelector('[aria-label="显示Refresh Token"]')`);
    await confirmCredentialPassword();
    await check("document.querySelector('#sp-refresh-token').value==='synthetic-jp-token'");
    await select('澳大利亚');
    await check("document.querySelector('#sp-refresh-token').value==='' && document.querySelector('#sp-refresh-token').type==='password' && document.querySelector('#sp-seller').value==='SELLER-AU'");
    await enter('#sp-seller','UNSAVED');
    const confirm = (label) => `[...document.querySelectorAll('[role=alertdialog] button')].find(x=>x.textContent===${JSON.stringify(label)})`;
    await click(tab('日本'));
    await click(confirm('保留并继续编辑'));
    await check("document.querySelector('#sp-seller').value==='UNSAVED'");
    await click(tab('日本'));
    await click(confirm('放弃并切换'));
    await check("document.querySelector('#sp-seller').value==='SELLER-JP'");
    await select('澳大利亚');
    await check("document.querySelector('#sp-seller').value==='SELLER-AU'");
    await evaluate('window.holdAmazon=true');
    await click(verify);
    await check('!!window.finishAmazon');
    await select('日本');
    await evaluate('window.holdAmazon=false;window.finishAmazon()');
    await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');
    await check("document.querySelector('#sp-marketplace').textContent.includes('Japan') && !document.querySelector('[role=dialog]').textContent.includes('Australia')");
    await call('Emulation.setDeviceMetricsOverride',{width:1440,height:960,deviceScaleFactor:1,mobile:false});
    await check("document.querySelector('[role=dialog] [data-slot=tabs]').dataset.orientation==='vertical'");
    await snapshot('amazon-sp-sellers');
    await evaluate('window.failAmazon=true');
    await click(verify);
    await check(tab('日本')+".textContent.includes('验证失败')");
    await evaluate('window.failAmazon=false');
    await enter('#sp-refresh-token','synthetic-invalid');
    await evaluate('window.rejectAmazonWrite=true');
    const unchanged = await evaluate('window.amazonSp');
    await click(saveButton);
    await check(tab('日本')+".textContent.includes('验证失败')");
    assert.deepEqual(await evaluate('window.amazonSp'),unchanged);
    await evaluate('window.rejectAmazonWrite=false');
    await click(tab('北美'));
    await click(confirm('放弃并切换'));
    await select('北美');
    await choose('sp-marketplace','Canada');
    await save();
    assert.equal(await evaluate('window.amazonSp.authorizations[0].selectedMarketplaceId'),'CA-fixture');
    assert.equal(await evaluate('window.amazonSp.defaultAuthorizationId'),original[2].id);
    await enter('#sp-client-secret','synthetic-rotation');
    await click(`document.querySelector('[aria-label="显示Client Secret"]')`);
    await check("document.querySelector('#sp-client-secret').type==='text'");
    await click(tab('日本'));
    await click(confirm('保留并切换'));
    await check("document.querySelector('#sp-client-secret').type==='password' && document.querySelector('#sp-seller').value==='SELLER-JP'");
    await save();
    assert.equal(await evaluate('window.amazonWrites.at(-1).hasSecret'),true);
    assert.equal(await evaluate("JSON.stringify([localStorage,sessionStorage]).includes('synthetic-')"),false);
    await call('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
    await check("document.querySelector('[role=dialog] [data-slot=tabs]').dataset.orientation==='horizontal'");
    await select('澳大利亚');
    await check("[...document.querySelectorAll('[role=dialog],.business-dialog,[role=tabpanel]')].every(el=>el.scrollWidth<=el.clientWidth+1)");
    await snapshot('amazon-sp-mobile');
    await close();
    await call('Emulation.clearDeviceMetricsOverride');
    await evaluate(`window.amazonSp.authorizations[1].health='unverified';
      window.amazonSp.authorizations[3].health='auth_expired';
      window.amazonSp.authorizations[3].lastError='请更新 Refresh Token 后重新验证。'`);
    await open('Amazon SP-API');
    await check(tab('欧洲 / 中东')+".textContent.includes('已保存待验证')");
    await check(tab('澳大利亚')+".textContent.includes('授权失效')");
    await select('澳大利亚');
    await check("document.querySelector('[role=dialog] [role=tabpanel]').textContent.includes('重新验证')");
    await snapshot('amazon-sp-status');
    await close();
    await call('Page.navigate',{url:base+'/app/settings/connections?category=shipping'});
    await check("document.body.textContent.includes('FedEx') && document.body.textContent.includes('UPS')");
    assert.equal(await evaluate("[...document.querySelectorAll('[role=article] button')].some(x=>x.textContent.includes('试算'))"),false);
    console.log('Amazon independent authorizations, actual marketplace filtering, explicit new seller token and shipping card single configuration entrance PASS');
    break integrationAudit;
  }
  await call('Page.navigate', { url: base + '/app/settings/mail' });
  await check("window.isSecureContext && document.body.textContent.includes('先配置 Gmail 集成')");
  assert.equal(
    await evaluate("!!document.querySelector('button[aria-label=添加邮箱账户]')"),
    false,
  );
  await check(`!!document.querySelector('a[href*="service=gmail"]')`);
  await evaluate(`document.querySelector('a[href*="service=gmail"]').click()`);
  await check("document.querySelector('[role=dialog]')?.textContent.includes('配置 Gmail')");
  await check("!!document.querySelector('[role=dialog] input:not([type=password]):not(:disabled)')");
  await check("!!document.querySelector('[role=dialog] input[type=password]:not(:disabled)')");
  await enter('[role=dialog] input:not([type=password])', 'fixture-app');
  await enter('[role=dialog] input[type=password]', 'fixture-gmail-key');
  const gmailTestBtn = buttonByText('测试配置');
  const gmailSaveBtn = buttonByText('保存配置');
  await check(gmailTestBtn + ' && !' + gmailTestBtn + '.disabled');
  await evaluate(gmailTestBtn + '.click()');
  await check("document.querySelector('[role=dialog]').textContent.includes('请先保存当前配置并授权邮箱，再测试实际连接')");
  assert.equal(await evaluate('window.gmail.configured'), false);
  await evaluate(buttonByText('权限明细') + '.click()');
  await check("document.querySelector('.integration-scopes')?.textContent.includes('userinfo.profile')");
  assert.deepEqual(await evaluate("[...document.querySelectorAll('[role=dialog] .integration-scopes')].map(grid=>grid.querySelectorAll('code').length)"),[5,2]);
  assert.equal(await evaluate("document.querySelector('[role=dialog]').textContent.includes('contacts.other.readonly')"),true);
  await evaluate(buttonByText('Pub/Sub 推送参数') + '.click()');
  await check("!!document.querySelector('[role=dialog] input[placeholder=\"my-gcp-project\"]')");
  assert.equal(await evaluate("document.querySelector('#gmail-webhook')?.value"), 'https://test.example.test/webhooks/gmail/pubsub');
  await enter('[role=dialog] input[placeholder="my-gcp-project"]', 'fixture-project');
  await evaluate("document.querySelector('[role=dialog] [role=switch]').click()");
  await check("document.querySelector('[role=dialog] [role=switch]').getAttribute('aria-checked')==='true'");
  await evaluate(gmailSaveBtn + '.click()');
  await check("!document.querySelector('[role=dialog][data-open]')");
  assert.equal(await evaluate('window.gmail.configured'), true);
  await check("document.body.textContent.includes('Gmail 配置已保存，Pub/Sub 参数未填齐，实时推送暂未启用。')");
  assert.equal(await evaluate("JSON.stringify(localStorage).includes('fixture-gmail-key')"), false);
  assert.deepEqual(await evaluate('window.revealCalls'), []);
  await evaluate("document.querySelector('[role=article][aria-label=\"Gmail\"] button')?.click()");
  await check("document.querySelector('[role=dialog]')?.textContent.includes('配置 Gmail')");
  await check("document.querySelector('#gmail-client-id')?.value==='fixture-app'");
  const gmailTestButton = buttonByText('测试配置');
  await evaluate("document.querySelector('#gmail-sync').click()");
  await check(gmailTestButton + ".disabled && document.body.textContent.includes('请先保存配置再测试')");
  assert.equal(await evaluate(gmailSaveBtn+'.disabled'), false);
  await evaluate("document.querySelector('#gmail-sync').click()");
  await check('!'+gmailTestButton+'.disabled');
  await enter('#gmail-client-id','replaced-app');
  assert.equal(await evaluate(gmailSaveBtn+'.disabled'),true,'a new client ID requires its own secret');
  assert.equal(await evaluate("document.querySelector('#gmail-secret').placeholder.includes('留空')"),false);
  await enter('#gmail-client-id','fixture-app');
  await check('!'+gmailSaveBtn+'.disabled');
  await evaluate(buttonByText('Pub/Sub 推送参数') + '.click()');
  await check("document.querySelector('[role=dialog] [role=switch]').getAttribute('aria-checked')==='false' && document.querySelector('[role=dialog] input[placeholder=\"my-gcp-project\"]').value==='fixture-project'");
  await check("!!document.querySelector('[role=dialog] button[aria-label=\"显示密钥\"]')");
  await evaluate("document.querySelector('[role=dialog] button[aria-label=\"显示密钥\"]').click()");
  await check(credentialPrompt + "?.type==='password'");
  await evaluate("[..."+credentialPrompt + ".closest('[role=dialog]').querySelectorAll('[data-slot=dialog-footer] button')].find(button=>button.textContent.trim()==='取消').click()");
  await check('!'+credentialPrompt);
  assert.deepEqual(await evaluate('window.revealCalls'), []);
  await evaluate("document.querySelector('[role=dialog] button[aria-label=\"显示密钥\"]').click()");
  await confirmCredentialPassword();
  await check("document.querySelector('[role=dialog] input[type=text][readonly]')?.value === 'fixture-gmail-key'");
  assert.equal(await evaluate("[JSON.stringify(localStorage),JSON.stringify(sessionStorage)].some(x=>x.includes('fixture-gmail-key'))"), false);
  await evaluate("document.querySelector('[role=dialog] button[aria-label=\"隐藏密钥\"]')?.click()");
  await check("!!document.querySelector('[role=dialog] input[type=password]')");
  assert.deepEqual(await evaluate('window.revealCalls'), ['gmail_client_secret']);
  await evaluate(buttonByText('关闭') + '?.click()');
  await check("!document.querySelector('[role=dialog][data-open]')");
  const gmailSwitch = 'document.querySelector(\'[role=switch][aria-label="启用 Gmail"]\')';
  await check(gmailSwitch + "?.getAttribute('aria-checked')==='true'");
  await evaluate(gmailSwitch + '.click()');
  await check(gmailSwitch + "?.getAttribute('aria-checked')==='false' && " + gmailSwitch + "?.getAttribute('aria-disabled')!=='true'");
  await evaluate('window.failNextToggle=true;' + gmailSwitch + '.click()');
  await check("document.body.textContent.includes('未能更新 Gmail 启用状态，请重试。') && " + gmailSwitch + "?.getAttribute('aria-checked')==='false' && " + gmailSwitch + "?.getAttribute('aria-disabled')!=='true'");
  await evaluate(gmailSwitch + '.click()');
  await check(gmailSwitch + "?.getAttribute('aria-checked')==='true'");
  // The OAuth return must bypass a fresh empty directory snapshot, and the
  // actual Gmail contract contains lifecycle fields not present in legacy fixtures.
  await evaluate("sessionStorage.setItem('fixture-gmail-authorized','1')");
  await call('Page.navigate', { url: base + '/app/settings/mail?gmail_oauth=connected' });
  await check("document.querySelector('[aria-label=\"已授权邮箱\"]')?.textContent.includes('authorized@example.test')");
  await evaluate("sessionStorage.removeItem('fixture-gmail-authorized')");
  await call('Page.navigate', { url: base + '/app/settings/chat' });
  const zernioGuide = 'section[aria-labelledby="zernio-channel-connection"]';
  const zernioGuideLink = zernioGuide + ' a[href*="service=zernio"]';
  await check(`!!document.querySelector('${zernioGuideLink}')`);
  await check("document.querySelector('[role=article][aria-label=WhatsApp]')?.textContent.includes('配置')");
  await evaluate(`document.querySelector('${zernioGuideLink}').click()`);
  await check(connectionHeading);
  await check("!!document.querySelector('[role=dialog] input[type=password]')");
  await enter('[role=dialog] input[type=password]', 'fixture-zernio-key');
  await evaluate(testButton + '.click()');
  await check("document.querySelector('[role=dialog]').textContent.includes('凭据验证通过')");
  assert.equal(await evaluate('window.zernio.configured'), false);
  await evaluate(saveButton + '.click()');
  await check(
    "document.querySelector('[role=article][aria-label=Zernio]').textContent.includes('授权过期')",
  );
  for (const [password,message] of [
    ['fixture-wrong-password','搞钱办登录密码验证失败。'],
    ['fixture-rate-limited-password','验证次数过多，请稍后重试。'],
  ]) {
    const show = "document.querySelector('[role=dialog] button[aria-label=\"显示API Key\"]')";
    await check(show + " && !" + show + ".disabled");
    await evaluate(show + '.click()');
    await confirmCredentialPassword(password);
    await check("document.querySelector('[role=dialog]').textContent.includes(" + JSON.stringify(message) + ")");
    await check("document.getElementById('zernio_api_key')?.type==='password' && document.getElementById('zernio_api_key').value===''");
  }
  await evaluate(`window.holdReveal=true;document.querySelector('[role=dialog] button[aria-label="显示API Key"]').click()`);
  await confirmCredentialPassword();
  await check("typeof window.finishReveal==='function'");
  const cancelReveal = `document.querySelector('[aria-label="取消显示API Key"]')`;
  await check(cancelReveal+"?.disabled===false");
  await evaluate(cancelReveal+'.click()');
  await check('window.revealAborted');
  await evaluate("window.holdReveal=false; window.finishReveal()");
  await check("document.querySelector('#zernio_api_key').type==='password' && !document.querySelector('#zernio_api_key').value");
  await revealSaved('API Key', 'zernio_api_key', 'fixture-zernio-key');
  const keyChangeWarning = "document.querySelector('[role=dialog]').textContent.includes('清除原收件账号绑定')";
  assert.equal(await evaluate(keyChangeWarning), false);
  await enter('#zernio_api_key','replacement-fixture');
  await check(keyChangeWarning);
  await enter('#zernio_api_key','');
  await check('!'+keyChangeWarning);
  await check("document.querySelector('[role=dialog]').textContent.includes('Studio Business')");
  await check("document.querySelector('[role=dialog]').textContent.includes('Studio FB page')");
  assert.equal(await evaluate("!!document.querySelector('[role=dialog] [data-slot=dialog-footer].workspace-card-surface')"), true);
  await evaluate("document.querySelector('[role=dialog] [aria-label=关闭]').click()");
  await check("!document.querySelector('[role=dialog][data-open]')");
  const connectionsUrl = await evaluate('location.pathname + location.search');
  const goTo = (path) => evaluate(`history.pushState(null, '', ${JSON.stringify(path)}); dispatchEvent(new PopStateEvent('popstate'))`);
  await goTo('/app/settings/chat');
  await check("document.querySelector('[role=article][aria-label=WhatsApp]')?.textContent.includes('配置')");
  assert.equal(await evaluate("document.querySelector('[role=article][aria-label=WhatsApp]').textContent.includes('管理授权')"), false);
  assert.equal(await evaluate("!!document.querySelector('#social-inbox-accounts')"), false);
  await check("document.querySelector('[role=article][aria-label=Instagram]')?.textContent.includes('需要重新授权')");
  assert.equal(await evaluate("document.querySelector('[role=article][aria-label=Facebook]').textContent.includes('配置')"), true);
  assert.equal(await evaluate(`!!document.querySelector('${zernioGuide}')`), false);
  await goTo('/app/chat');
  await check("!!document.querySelector('.cx-detail')");
  await check("document.body.textContent.includes('配置聊天收件账号')");
  await goTo('/app/settings/chat');
  await evaluate("document.querySelector('[role=article][aria-label=WhatsApp] button')?.click()");
  await check("document.querySelector('[role=dialog]')?.textContent.includes('配置 WhatsApp')");
  assert.equal(await evaluate("document.querySelector('[role=dialog]').textContent.includes('Studio Business')"), true);
  assert.equal(await evaluate("document.querySelector('[role=dialog]').textContent.includes('Studio FB page')"), false);
  await check("!!document.querySelector('[aria-label=\"接收 Studio Business 的会话\"]')");
  await evaluate("document.querySelector('[aria-label=\"接收 Studio Business 的会话\"]').click()");
  const saveChannelBtn = "[...document.querySelectorAll('[role=dialog] button')].find(x=>x.textContent.trim()==='保存配置')";
  await check(saveChannelBtn + ' && !' + saveChannelBtn + '.disabled');
  await evaluate(saveChannelBtn + '.click()');
  await check('window.inboxBound');
  await check("document.querySelector('[role=article][aria-label=WhatsApp]')?.textContent.includes('1 / 1 个收件账号')");
  await goTo('/app/chat');
  await check("!!document.querySelector('[aria-label=\"聊天账号筛选\"] img')");
  await check("!!document.querySelector('.cx-row')");
  await evaluate("document.querySelector('.cx-row')?.click()");
  await check("!!document.querySelector('.cx-detail') && document.body.textContent.includes('Current inbox text <img src=no>')");
  assert.equal(await evaluate("!!document.querySelector('[aria-label=聊天记录] img[src=no]')"), false);
  await evaluate("[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='加载更早消息').click()");
  await check("document.body.textContent.includes('Earlier inbox text')");
  assert.equal(await evaluate("document.body.textContent.includes('Current inbox text')"), true);
  const setReply = (value) => evaluate(`(() => { const field=document.querySelector('textarea[aria-label=输入回复]');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,${JSON.stringify(value)});
    field.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  await setReply('Scoped reply');
  const send = "document.querySelector('[aria-label=发送回复]')";
  await check(send + ' && !' + send + '.disabled');
  await evaluate(send + '.click()');
  await check("document.body.textContent.includes('发送结果未确认')");
  await setReply('Different draft');
  await evaluate(send + '.click()');
  await check("document.body.textContent.includes('平台未接受这条回复')");
  await setReply('Scoped reply');
  await evaluate(send + '.click()');
  await check("document.querySelector('[aria-label=聊天记录]').textContent.includes('Scoped reply')");
  assert.equal(await evaluate("replyRequests.length===3 && replyRequests[0]===replyRequests[2] && replyRequests[0]!==replyRequests[1]"), true);
  await check("document.querySelector('[aria-label=聊天记录]').textContent.includes('已送达')");
  await evaluate("window.inboxToken='fixture:1'");
  await check("document.querySelector('[aria-label=聊天记录]').textContent.includes('Webhook wake-up fixture')", 160);
  await goTo(connectionsUrl);
  await check("!!document.querySelector('[role=article][aria-label=Zernio]')");
  await evaluate(
    "[...document.querySelectorAll('[role=tab]')].find(x=>x.textContent==='工具').click()",
  );
  const selector = '[role=article][aria-label=Frankfurter]';
  const toggle = "document.querySelector('" + selector + " [role=switch]')";
  await check(toggle + "?.getAttribute('aria-checked')==='false'");
  await evaluate(toggle + '.click()');
  await check(toggle + "?.getAttribute('aria-checked')==='true'");
  await evaluate(
    'document.querySelector(' +
      JSON.stringify(selector + ' button[aria-label="配置 Frankfurter"]') +
      ').click()',
  );
  await check(connectionHeading);
  await check(testButton + ' && !' + testButton + '.disabled');
  await evaluate(testButton + '.click()');
  await check("document.querySelector('[role=dialog]').textContent.includes('测试草稿结果')");
  assert.deepEqual(await evaluate('window.integrationRequests'), [
    { method: 'PATCH', providerId: 'frankfurter', input: { enabled: true, revision: null } },
    {
      method: 'POST',
      input: {
        apiUrl: 'https://api.frankfurter.dev/v2',
        baseCurrency: 'CNY',
        enabledAssets: ['USD', 'EUR'],
      },
    },
  ]);
  await evaluate(
    "[...document.querySelectorAll('[role=dialog] button')].find(x=>x.textContent==='全选').click()",
  );
  await check(
    "!document.querySelector('[role=dialog]').textContent.includes('测试草稿结果') && document.querySelector('[role=dialog]').textContent.includes('待检测')",
  );
  assert.equal(await evaluate('window.integrationRequests.length'), 2);
  await evaluate(
    "[...document.querySelectorAll('[role=dialog] button')].find(x=>x.textContent==='保存配置').click()",
  );
  await check("document.querySelector('[data-sonner-toast] [data-placement=top]')?.textContent.includes('Frankfurter 配置已保存。')");
  await wait(200);
  const closePoint = await evaluate(`(() => {
    const box = document.querySelector('[role=dialog] [aria-label=关闭配置]').getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height * 0.12 };
  })()`);
  await call('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    button: 'left',
    clickCount: 1,
    ...closePoint,
  });
  await wait(160);
  await call('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    button: 'left',
    clickCount: 1,
    ...closePoint,
  });
  await check("!document.querySelector('[role=dialog][data-open]')");
  // Closing the editor and saving its configuration can trigger a background
  // refresh. Wait for the confirmed enabled switch before issuing a disable.
  await check(toggle + "?.getAttribute('aria-checked')==='true' && !" + toggle + ".disabled");
  const requestsBeforeDisable = await evaluate('window.integrationRequests.length');
  await evaluate(toggle + '.click()');
  await check('window.integrationRequests.length > ' + requestsBeforeDisable);
  await check(toggle + "?.getAttribute('aria-checked')==='false'");
  assert.equal(await evaluate('window.integrationRequests.length'), requestsBeforeDisable + 1);
  assert.deepEqual(await evaluate('window.integrationRequests.at(-1)'), {
    method: 'PATCH',
    providerId: 'frankfurter',
    input: { enabled: false, revision: null },
  });
  await evaluate("sessionStorage.setItem('fixture-mode','sample')");
  await call('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await navigate();
  await check("!!document.querySelector('[role=article][aria-label=Zernio]')");
  assert.equal(
    await evaluate("!!document.querySelector('[role=article][aria-label=Zernio] button')"),
    false,
  );
  assert.equal(await evaluate('zernioChecks'), 0);
  await evaluate("sessionStorage.removeItem('fixture-mode')");
  await call('Page.navigate', { url: base + '/app/settings/ai' });
  await check(
    "location.pathname.endsWith('/settings/ai') && [...document.querySelectorAll('span')].filter(x=>x.textContent==='未接入').length >= 6",
  );
  assert.equal(
    await evaluate(
      "[...document.querySelectorAll('button')].some(x=>x.textContent.trim()==='编辑指令')",
    ),
    false,
  );
  await navigate();
  await open('Zernio');
  await check("!!document.querySelector('[role=dialog] input[type=password]')");
  await enter('[role=dialog] input[type=password]', 'fixture-zernio-key');
  await check(testButton + ' && !' + testButton + '.disabled');
  await evaluate(
    "sessionStorage.setItem('fixture-session-expired','1'); " + testButton + '.click()',
  );
  await check(
    "location.pathname === '/sign-in' && !!document.querySelector('input[type=password]')",
  );
  // Every document receives a stale demo session. It must never restore server sign-in.
  await navigate();
  await check(
    "location.pathname === '/sign-in' && !!document.querySelector('input[type=password]')",
  );
  console.log(
    'Verified channel tabs, explicit credential reveal, Gmail and Zernio guides, Frankfurter, and sample mode.',
  );
} finally {
  await browser?.close();
}
