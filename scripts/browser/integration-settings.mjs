import { startIsolatedChromium } from './isolated-chromium.mjs';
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
let browser;
integrationAudit: try {
  browser = await startIsolatedChromium({ prefix: 'getrich-integrations-', extraArgs: fixtureLoopback, loopbackFixtureHost });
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
  await call('Network.setBlockedURLs', { urls: [new URL('/api/*', base).href, 'https://*/*'] });
  await call('Page.addScriptToEvaluateOnNewDocument', {
    source: `{
      const email='zernio@example.test';
      const dataSource=sessionStorage.getItem('fixture-mode')||'live';
      sessionStorage.setItem('fcj-demo-session-v1', JSON.stringify({email}));
      localStorage.setItem('fcj-account-profile:'+email, JSON.stringify({dataSource}));
      const native=window.fetch;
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
      window.channelSettings={whatsapp:{enabled:false},facebook:{enabled:false},instagram:{enabled:false}};
      window.inboxAccounts=[];
      const buildInboxConfig=()=>{
        const channels=['instagram','facebook','whatsapp'].map(ch=>{
          const selectedCount=window.inboxAccounts.filter(id=>{
            const acc=socialAccounts.find(a=>a.id===id);
            return acc?.channel===ch;
          }).length;
          const configuredEnabled=window.channelSettings[ch]?.enabled ?? (selectedCount>0);
          return {channel:ch,configuredEnabled,effectiveEnabled:window.zernio.enabled && configuredEnabled,selectedAccountCount:selectedCount};
        });
        return {
          configured:window.zernio.configured,
          serviceEnabled:window.zernio.enabled,
          accountsUnavailable:false,
          revision:'inbox-revision',
          accounts:socialAccounts,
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
        requiredScopes:['https://www.googleapis.com/auth/gmail.modify','https://www.googleapis.com/auth/gmail.settings.basic'],
      };
      window.zernio={configured:false,enabled:true,revision:null,hasApiKey:false,hasWebhookSecret:false,webhookUrl:'https://test.example.test/webhooks/zernio'};
      window.googleTranslate={configured:false,enabled:true,revision:null,health:'not_connected',defaultTargetLanguage:'zh-CN'};
      window.vaultwarden={configured:${process.argv.some(arg=>['--vault-switch-only','--vault-unlock-only','--vault-pin-only'].includes(arg))},enabled:${process.argv.some(arg=>['--vault-switch-only','--vault-unlock-only','--vault-pin-only'].includes(arg))}&&sessionStorage.getItem('fixture-vault-disabled')!=='1',revision:sessionStorage.getItem('fixture-vault-rev')||'vault-rev1',health:sessionStorage.getItem('fixture-vault-disabled')==='1'?'disabled':'healthy'};
      window.vaultPinConfigured=sessionStorage.getItem('fixture-vault-pin')==='1';
      window.fixturePin=sessionStorage.getItem('fixture-pin-code')||'804291';
      const vaultConfig=()=>({revision:window.vaultwarden.revision,origin:'https://vault.example.test/vault',enabled:window.vaultwarden.enabled,verifiedVersion:'1.38.0',vaultEmail:'vault@example.test',hasPassword:true,hasPin:window.vaultPinConfigured});
      window.aiTranslation={configured:false,enabled:false,revision:null,verified:false,model:'gpt-5-mini'};
      window.etsy={configured:false,enabled:true,authorized:false,hasSharedSecret:false,health:'not_connected',revision:null,scopes:['shops_r'],shops:[],callbackUrl:'https://test.example.test/api/integrations/etsy/callback'};
      window.etsyWrites=[];
      const caps={canConfigure:true,canToggle:true,canAuthorize:true,canSync:true,canWebhook:true,canHealthCheck:true};
      const summary=(providerId, cfg)=>({providerId,enabled:cfg.enabled,configured:cfg.configured,health:cfg.health,runtimeState:!cfg.configured?'unconfigured':cfg.enabled?'active':'paused',revision:cfg.revision,capabilities:{...caps,canToggle:cfg.configured}});
      const lifecycleList=()=>({integrations:[
        {providerId:'gmail',enabled:window.gmail.enabled,configured:window.gmail.configured,health:window.gmail.configured?(window.gmail.enabled?'healthy':'disabled'):'not_connected',runtimeState:window.gmail.configured?(window.gmail.enabled?'active':'paused'):'unconfigured',connectedAccounts:window.gmail.configured?0:null,lastCheckedAt:null,updatedAt:null,revision:window.gmail.revision,capabilities:{...caps,canToggle:window.gmail.configured}},
        {providerId:'zernio',enabled:window.zernio.enabled,configured:window.zernio.configured,health:window.zernio.configured?(window.zernio.enabled?'healthy':'disabled'):'not_connected',runtimeState:window.zernio.configured?(window.zernio.enabled?'active':'paused'):'unconfigured',connectedAccounts:window.zernio.configured?2:null,lastCheckedAt:null,updatedAt:null,revision:window.zernio.revision,capabilities:{...caps,canSync:false,canToggle:window.zernio.configured}},
        {providerId:'frankfurter',enabled:window.frankfurter.enabled,configured:true,health:window.frankfurter.enabled?'healthy':'disabled',runtimeState:window.frankfurter.enabled?'active':'paused',connectedAccounts:null,lastCheckedAt:window.frankfurter.lastCheckedAt,updatedAt:null,revision:null,capabilities:{...caps,canAuthorize:false,canSync:false,canWebhook:false}},
        summary('google-translate',window.googleTranslate),
        summary('etsy',window.etsy),
        summary('vaultwarden',window.vaultwarden),
      ]});
      const now='2026-12-14T07:20:00.000Z';
      window.fetch=async (uri,init) => {
        const req = uri instanceof Request ? uri : new Request(new URL(uri,location.origin),init);
        const {pathname}=new URL(req.url);
        const method=req.method;
        const readBody=async () => JSON.parse(await req.clone().text());
        if(pathname==='/api/account/session') return Promise.resolve(sessionStorage.getItem('fixture-session-expired')
          ? Response.json({error:'login_required'},{status:401}) : Response.json({email,isSuperAdmin:true,vaultwardenOrigin:window.vaultwarden.enabled?'https://vault.example.test/vault':undefined}));
        if(pathname==='/api/account/integrations/vaultwarden'&&method==='GET') return Response.json(vaultConfig());
        if(pathname==='/api/account/integrations/vaultwarden/test'&&method==='POST') return Response.json({origin:'https://vault.example.test/vault',version:'1.38.0'});
        if(pathname==='/api/account/mail-preferences') return Promise.resolve(Response.json({}));
        if(pathname==='/api/account/chat/connections') return Response.json({error:'not_found'},{status:404});
        if(pathname==='/api/account/chat/inbox/configuration'){
          if(method==='PUT'){
            const input=await readBody();
            if(input.revision!=='inbox-revision' || input.accountIds.some(x=>!socialAccounts.some(a=>a.id===x))) throw Error('Wrong inbox scope');
            window.inboxAccounts=[...input.accountIds];
            window.inboxBound=window.inboxAccounts.includes('fixture-wa');
          }
          return Response.json(buildInboxConfig());
        }
        if(pathname==='/api/account/chat/inbox/configuration/channel' && method==='PATCH'){
          const input=await readBody();
          if(input.revision!=='inbox-revision') return Response.json({error:'integration_changed'},{status:409});
          if(typeof input.enabled==='boolean'){
            window.channelSettings[input.channel]={enabled:input.enabled};
          }
          if(Array.isArray(input.accountIds)){
            const others=window.inboxAccounts.filter(id=>socialAccounts.find(a=>a.id===id)?.channel!==input.channel);
            const valid=input.accountIds.filter(id=>socialAccounts.some(a=>a.id===id && a.channel===input.channel));
            if(valid.length!==input.accountIds.length) return Response.json({error:'inbox_account_unavailable'},{status:422});
            window.inboxAccounts=[...others,...valid];
            if(!(input.channel in window.channelSettings) || valid.length>0 && !window.channelSettings[input.channel].enabled){
              if(typeof input.enabled!=='boolean' && valid.length>0) window.channelSettings[input.channel]={enabled:true};
            }
          }
          window.inboxBound=window.inboxAccounts.includes('fixture-wa') && window.zernio.enabled && (window.channelSettings.whatsapp?.enabled ?? false);
          return Response.json(buildInboxConfig());
        }
        if(pathname==='/api/account/chat/inbox' || pathname==='/api/account/chat/inbox/page'){
          const activeAccounts=socialAccounts.filter(a=>window.inboxAccounts.includes(a.id) && window.zernio.enabled && (window.channelSettings[a.channel]?.enabled ?? false));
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
          const {credential,revision,account_password}=await readBody();
          if(!account_password) throw Error('Missing explicit password verification');
          window.revealCalls.push(credential);
          if(account_password==='fixture-wrong-password') return Response.json({error:'credential_reauthentication_failed'},{status:403});
          if(account_password==='fixture-rate-limited-password') return Response.json({error:'too_many_attempts'},{status:429,headers:{'Retry-After':'60'}});
          if(account_password!=='fixture-account-password') throw Error('Unexpected fixture password');
          const keys={gmail_client_secret:'fixture-gmail-key',zernio_api_key:'fixture-zernio-key'};
          const expected=credential==='zernio_api_key'?window.zernio.revision:window.gmail.revision;
          if(revision!==expected || !(credential in keys)) return Response.json({error:'integration_changed'},{status:409});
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
        if(pathname==='/api/account/integrations/google-translate'){
          if(method==='PUT'){
            const input=await readBody();
            if(input.apiKey!=='synthetic-google-key') throw Error('Wrong Google draft');
            window.googleTranslate={...window.googleTranslate,configured:true,revision:'gt1',health:'unverified'};
          }
          return Response.json(window.googleTranslate);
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
    const button = `[role=article][aria-label=${provider}] button`;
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
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(value)});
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
    await call('Page.navigate',{url:base+'/app/settings/connections?category=tools'});
    await open('Vaultwarden');
    await check("!!"+buttonByText('重置解锁码')+" && !document.querySelector('#vault-setup-code')");
    await evaluate(buttonByText('重置解锁码')+'.click()');
    const recoveryPassword="[role=dialog] input[type=password]:not([inputmode=numeric]):not(#vaultMasterPassword)";
    const recoveryPin="[role=dialog] input[inputmode=numeric]";
    await check("!!"+buttonByText('确认重置'));
    for (const width of [1440, 390, 320]) {
      await call('Emulation.setDeviceMetricsOverride', {width,height:900,deviceScaleFactor:1,mobile:false});
      await wait(100);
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
    await call('Page.navigate',{url:base+'/app/vault'});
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
    await enter('#vault-unlock-code','721459');
    await evaluate(pageButton('解锁保险库')+'.click()');
    await check('!!'+pageButton('锁定保险库'));
    await evaluate(pageButton('锁定保险库')+'.click()');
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
    console.log('Vault PIN initial setup, hidden configured PIN, verified recovery, failed SDK login rejection, PIN-only unlock PASS (synthetic worker)');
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
    await call('Page.reload');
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
    await evaluate(saveButton + '.click()');
    await check("document.querySelector('[role=dialog]').textContent.includes('请填写与此 Etsy Keystring 对应的 Shared Secret')");
    assert.deepEqual(await evaluate('window.etsyWrites'), []);
    await enter('#etsy-shared-secret', 'synthetic-etsy-secret');
    await evaluate(saveButton + '.click()');
    await check("document.querySelector('[role=dialog]').textContent.includes('Etsy 应用配置已保存')");
    await check("document.querySelector('#etsy-shared-secret').type==='password' && document.querySelector('#etsy-shared-secret').value===''");
    await evaluate(saveButton + '.click()');
    await check('window.etsyWrites.length===2');
    assert.deepEqual(await evaluate('window.etsyWrites'), [
      { keystring: 'first-fixture', hasSecret: true },
      { keystring: 'first-fixture', hasSecret: false },
    ]);
    await enter('#etsy-keystring', 'replacement-fixture');
    await evaluate(saveButton + '.click()');
    await check("document.querySelector('[role=dialog]').textContent.includes('请填写与此 Etsy Keystring 对应的 Shared Secret')");
    assert.equal(await evaluate('window.etsyWrites.length'), 2);
    assert.equal(await evaluate("JSON.stringify(localStorage).includes('synthetic-etsy-secret')"), false);
    console.log('Live integration cards: Google save immediately enables the switch, failed toggle rolls back with feedback; Etsy secret and OAuth feedback validated.');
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
  const gmailSaveBtn = buttonByText('保存');
  await check(gmailTestBtn + ' && !' + gmailTestBtn + '.disabled');
  await evaluate(gmailTestBtn + '.click()');
  await check("document.querySelector('[role=dialog]').textContent.includes('请先保存当前配置并授权邮箱，再测试实际连接')");
  assert.equal(await evaluate('window.gmail.configured'), false);
  assert.equal(await evaluate("document.querySelector('[role=dialog] input[placeholder=\"https://test.example.test/webhooks/gmail/pubsub\"]')?.value"), 'https://test.example.test/webhooks/gmail/pubsub');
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
  await check("document.querySelector('[role=dialog] [role=switch]').getAttribute('aria-checked')==='false' && document.querySelector('[role=dialog] input[placeholder=\"my-gcp-project\"]').value==='fixture-project'");
  await check("!!document.querySelector('[role=dialog] button[aria-label=\"查看已保存密钥\"]')");
  await evaluate("document.querySelector('[role=dialog] button[aria-label=\"查看已保存密钥\"]').click()");
  await check(credentialPrompt + "?.type==='password'");
  await evaluate("[..."+credentialPrompt + ".closest('[role=dialog]').querySelectorAll('[data-slot=dialog-footer] button')].find(button=>button.textContent.trim()==='取消').click()");
  await check('!'+credentialPrompt);
  assert.deepEqual(await evaluate('window.revealCalls'), []);
  await evaluate("document.querySelector('[role=dialog] button[aria-label=\"查看已保存密钥\"]').click()");
  await confirmCredentialPassword();
  await check("document.querySelector('[role=dialog] input[type=text][readonly]')?.value === 'fixture-gmail-key'");
  assert.equal(await evaluate("[JSON.stringify(localStorage),JSON.stringify(sessionStorage)].some(x=>x.includes('fixture-gmail-key'))"), false);
  await evaluate("document.querySelector('[role=dialog] button[aria-label=\"隐藏密钥\"]')?.click()");
  await check("!!document.querySelector('[role=dialog] input[type=password]')");
  assert.deepEqual(await evaluate('window.revealCalls'), ['gmail_client_secret']);
  await evaluate(buttonByText('取消') + '?.click()');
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
  await check("document.querySelector('[role=article][aria-label=WhatsApp]')?.textContent.includes('配置 Zernio')");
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
  await revealSaved('API Key', 'zernio_api_key', 'fixture-zernio-key');
  await check("document.querySelector('[role=dialog]').textContent.includes('Studio Business')");
  await check("document.querySelector('[role=dialog]').textContent.includes('Studio FB page')");
  assert.equal(await evaluate("!!document.querySelector('[role=dialog] footer.workspace-card-surface')"), true);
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
  await check("document.querySelector('[role=dialog]').textContent.includes('配置已保存')");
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
