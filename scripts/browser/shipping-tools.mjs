// Isolated real-browser smoke for the Tools workspace; no live carrier/backend network.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { startIsolatedChromium } from './isolated-chromium.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const frontend = resolve(root, 'app/frontend');
const port = Number(process.env.GETRICH_SHIPPING_FIXTURE_PORT || 4197);
assert.ok(Number.isInteger(port) && port > 1024 && port !== 4178);
const origin = 'http://127.0.0.1:' + port;
const name = 'shipping-tools-fixture-' + process.pid + '.html';
const path = resolve(frontend, name);
let browser, vite;
let logs = '';
const fixture = `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module">
import React from 'react';
import {createRoot} from 'react-dom/client';
import {QueryClientProvider} from '@tanstack/react-query';
import {ThemeProvider} from 'next-themes';
import '/src/styles/index.css';
import {ToolsPage} from '/src/features/tools/ToolsPage.tsx';
import {setActiveCacheScope,getMemoryCacheScope,appQueryClient} from '/src/lib/query-client';
import {toolsSettingsKey} from '/src/services/tools.ts';
const scope=(email)=>setActiveCacheScope({serverOrigin:location.origin,accountEmail:email,dataSource:'live'});
const settings={enabled:true,available:true,effectiveEnabled:true,canManage:true,originCountry:'CN',originPostalCode:'518000',originCity:'Shenzhen',originStateProvince:'GD',revision:'one',availableProviders:[
 {providerId:'fedex',carrierName:'FedEx',environment:'production'},{providerId:'ups',carrierName:'UPS',environment:'sandbox'},{providerId:'yuntu',carrierName:'YunTu',environment:'production'}
]};
const quote=(providerId,carrierName,serviceName,currency,totalAmount,isSandbox)=>({providerId,carrierName,serviceName,currency,totalAmount,isSandbox,deliveryDate:'2027-01-04',transitDays:'3',billedWeight:'2',billedWeightUnit:'kg',rateKind:providerId==='fedex'?'negotiated':'public',surcharges:[]});
const result={carriers:[
 {providerId:'fedex',carrierName:'FedEx',durationMs:10,success:true,quotes:[quote('fedex','FedEx','International Priority','USD','32.00',false),{...quote('fedex','FedEx','Economy','USD','24.00',false),rateKind:'unknown'}]},
 {providerId:'ups',carrierName:'UPS',durationMs:20,success:true,warning:'Fixture UPS date not supported',quotes:[quote('ups','UPS','UPS Saver','CNY','200.00',true)]},
 {providerId:'yuntu',carrierName:'YunTu',durationMs:30,success:false,quotes:[],error:'Fixture carrier timeout',warning:'Fixture YunTu origin channel'}
]};
window.requests=[];window.hold=false;window.disabled=false;
window.fetch=async(input,init)=>{
 const req=input instanceof Request?input:new Request(new URL(input,location.origin),init);
 const url=new URL(req.url);
 if(url.pathname==='/api/account/tools/settings')return Response.json(window.disabled?{...settings,effectiveEnabled:false,enabled:false}:settings);
 if(url.pathname==='/api/account/tools/shipping-rates'){
  const body=await req.json();window.requests.push(body);
  if(window.hold)await new Promise(r=>{window.releaseQuote=r});
  if(body.providers?.length===1&&body.providers[0]==='ups')return Response.json({carriers:[result.carriers[1]]});
  return Response.json(body.customsDeclaration?result:{carriers:[{providerId:'fedex',carrierName:'FedEx',durationMs:0,success:false,quotes:[],error:'Fixture FedEx requires customs'},...result.carriers.slice(1)]});
 }
 throw Error('Unmocked request '+url.pathname);
};
scope('alice@example.test');
window.changeScope=()=>scope('bob@example.test');
window.onlyUps=()=>appQueryClient.setQueryData(toolsSettingsKey(getMemoryCacheScope()),{...settings,revision:'ups-only',availableProviders:settings.availableProviders.filter(p=>p.providerId==='ups')});
window.disableTool=()=>{window.disabled=true;appQueryClient.setQueryData(toolsSettingsKey(getMemoryCacheScope()),{...settings,effectiveEnabled:false,enabled:false});};
createRoot(document.getElementById('root')).render(React.createElement(ThemeProvider,{attribute:'class'},React.createElement(QueryClientProvider,{client:appQueryClient},React.createElement(ToolsPage))));
</script></body></html>`;
try {
  await writeFile(path, fixture, { flag: 'wx' });
  vite = spawn(
    process.execPath,
    [
      resolve(root, 'node_modules/vite/bin/vite.js'),
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--strictPort',
    ],
    {
      cwd: frontend,
      env: { ...process.env, FACAI_ACCOUNT_API_BUILD: '1', GETRICH_VAULT_PROTOTYPE: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  for (const stream of [vite.stdout, vite.stderr])
    stream.on('data', (x) => (logs = (logs + x.toString()).slice(-5000)));
  let ready = false;
  for (let i = 0; i < 100; i++) {
    if (vite.exitCode !== null) break;
    try {
      const res = await fetch(origin + '/' + name, { signal: AbortSignal.timeout(500) });
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {}
    await wait(100);
  }
  assert.ok(ready, 'isolated Vite did not start: ' + logs);
  browser = await startIsolatedChromium({ prefix: 'getrich-shipping-tools-' });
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
    for (let i = 0; i < 180; i++) {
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
  const click = (label) =>
    evaluate(
      'Array.from(document.querySelectorAll("button")).find(b=>b.textContent.trim()===' +
        JSON.stringify(label) +
        ').click()',
    );
  const setInput = (id, value) =>
    evaluate(
      `(() => {const el=document.getElementById(${JSON.stringify(id)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}));})()`,
    );
  await call('Page.enable');
  await call('Network.enable');
  // No backend calls; browser host resolver also rejects external network.
  await call('Network.setBlockedURLs', { urls: [origin + '/api/*', 'https://*/*'] });
  await call('Page.navigate', { url: origin + '/' + name });
  await until(hasText('打开工具'));
  await click('打开工具');
  await until(hasText('发货地区'));
  assert.equal(await evaluate('!!document.getElementById("shipping-postcode")'), false);
  assert.equal(await evaluate('!!document.getElementById("shipping-destinationCity")'), false);
  const pickCountry = async (query, code) => {
    await evaluate(
      'document.getElementById("shipping-country").closest("[data-slot=input-group]").querySelector("[data-slot=combobox-clear]")?.click()',
    );
    await until('document.getElementById("shipping-country").value===""');
    await evaluate('document.getElementById("shipping-country").focus()');
    await call('Input.insertText', { text: query });
    await until(
      `Array.from(document.querySelectorAll("[role=option]")).some(x=>x.textContent.trim().endsWith(${JSON.stringify(code)}))`,
    );
    await evaluate(
      `Array.from(document.querySelectorAll("[role=option]")).find(x=>x.textContent.trim().endsWith(${JSON.stringify(code)})).click()`,
    );
  };
  await pickCountry('香港', 'HK');
  await until('!!document.getElementById("shipping-destinationCity")');
  assert.equal(await evaluate('!!document.getElementById("shipping-postcode")'), false);
  await setInput('shipping-destinationCity', 'Kowloon');
  await pickCountry('AE', 'AE');
  await until('!!document.getElementById("shipping-destinationCity")');
  assert.equal(await evaluate('document.getElementById("shipping-destinationCity").value'), '');
  await pickCountry('United Kingdom', 'GB');
  await until('!!document.getElementById("shipping-postcode")');
  assert.equal(await evaluate('!!document.getElementById("shipping-destinationCity")'), false);
  await pickCountry('United States', 'US');
  await until(
    '!!document.getElementById("shipping-postcode")&&!!document.getElementById("shipping-destinationCity")',
  );
  assert.equal(
    await evaluate('!!document.getElementById("shipping-destinationStateProvince")'),
    false,
  );
  await click('更多地址字段');
  await until('document.getElementById("shipping-destinationStateProvince")!==null');
  await setInput('shipping-destinationStateProvince', 'CA');
  await setInput('shipping-postcode', '90210');
  await setInput('shipping-weight', '2');
  assert.equal(await evaluate('requests.length'), 0, 'quote fired before click');
  await click('查询运费');
  await until(hasText('Fixture FedEx requires customs'));
  await until(hasText('UPS Saver'));
  assert.equal(await evaluate('requests.length'), 1);
  assert.equal(await evaluate('requests[0].customsDeclaration??null'), null);
  await click('跨境货品申报（仅询价）');
  await setInput('shipping-customs-description', 'Printed cards');
  await click('查询运费');
  await until(hasText('请填写完整的跨境货品申报'));
  assert.equal(await evaluate('requests.length'), 1);
  await evaluate('document.getElementById("shipping-customs-manufacture").focus()');
  await call('Input.insertText', { text: 'China' });
  await until(
    'Array.from(document.querySelectorAll("[role=option]")).some(x=>x.textContent.trim().endsWith("CN"))',
  );
  await evaluate(
    'Array.from(document.querySelectorAll("[role=option]")).find(x=>x.textContent.trim().endsWith("CN")).click()',
  );
  await setInput('shipping-customs-quantity', '1');
  await setInput('shipping-customs-netWeightKg', '1');
  await setInput('shipping-customs-declaredValue', '20');
  await setInput('shipping-customs-declaredCurrency', 'USD');
  await evaluate('document.getElementById("shipping-customs-payer").click()');
  await until(
    'Array.from(document.querySelectorAll("[role=option]")).some(x=>x.textContent.trim()==="发件人")',
  );
  await evaluate(
    'Array.from(document.querySelectorAll("[role=option]")).find(x=>x.textContent.trim()==="发件人").click()',
  );
  await click('查询运费');
  await until(hasText('International Priority'));
  assert.deepEqual(await evaluate('requests[1].customsDeclaration'), {
    description: 'Printed cards',
    countryOfManufacture: 'CN',
    quantity: 1,
    netWeightKg: 1,
    declaredValue: 20,
    declaredCurrency: 'USD',
    dutiesPayer: 'sender',
  });
  await until(hasText('UPS Saver'));
  await until(hasText('测试报价'));
  await until(hasText('Fixture carrier timeout'));
  await until(hasText('Fixture UPS date not supported'));
  await until(hasText('Fixture YunTu origin channel'));
  await until(hasText('协议价'));
  await until(hasText('公开价'));
  await until(hasText('费率类型未确认'));
  assert.equal(await evaluate('requests.length'), 2);
  assert.deepEqual(
    await evaluate(
      '({country:requests[0].destinationCountry,weight:requests[0].weight,state:requests[0].destinationStateProvince,origin:requests[0].originCountry})',
    ),
    { country: 'US', weight: 2, state: 'CA' },
  );
  assert.equal(await evaluate(hasText('32.00 USD')), true);
  assert.equal(await evaluate(hasText('200.00 CNY')), true);
  await evaluate('document.querySelector("[aria-label=筛选运输商]").click()');
  await until(
    'Array.from(document.querySelectorAll("[role=option]")).some(x=>x.textContent.trim()==="UPS")',
  );
  await evaluate(
    'Array.from(document.querySelectorAll("[role=option]")).find(x=>x.textContent.trim()==="UPS").click()',
  );
  await until(hasText('UPS Saver'));
  assert.equal(await evaluate(hasText('International Priority')), false);
  assert.equal(await evaluate(hasText('Fixture carrier timeout')), true);
  await evaluate('window.hold=true');
  await click('查询运费');
  await until('typeof releaseQuote==="function"');
  await setInput('shipping-weight', '3');
  await evaluate('releaseQuote();window.hold=false');
  await wait(250);
  assert.equal(
    await evaluate(hasText('International Priority')),
    false,
    'stale quote reappeared after editing',
  );
  await click('查询运费');
  await until(hasText('International Priority'));
  await call('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await wait(150);
  assert.ok(
    await evaluate('document.documentElement.scrollWidth<=document.documentElement.clientWidth+1'),
    'narrow view overflowed page instead of scrolling table',
  );
  await call('Emulation.clearDeviceMetricsOverride');
  await evaluate('window.hold=true');
  await click('查询运费');
  await until('typeof releaseQuote==="function" && requests.length===5');
  await evaluate('changeScope();releaseQuote();window.hold=false');
  await until('document.getElementById("shipping-country")!==null');
  await wait(250);
  assert.equal(
    await evaluate(hasText('International Priority')),
    false,
    'old account quote reappeared',
  );
  assert.equal(
    await evaluate('!!document.getElementById("shipping-customs-description")'),
    false,
    'previous account customs declaration was retained',
  );
  await evaluate('window.onlyUps()');
  await until('document.getElementById("shipping-country")?.value===""');
  await evaluate('document.getElementById("shipping-country").focus()');
  await call('Input.insertText', { text: 'United States' });
  await until(
    'Array.from(document.querySelectorAll("[role=option]")).some(x=>x.textContent.trim().endsWith("US"))',
  );
  await evaluate(
    'Array.from(document.querySelectorAll("[role=option]")).find(x=>x.textContent.trim().endsWith("US")).click()',
  );
  await until(hasText('跨境货品申报（仅询价）'));
  await click('跨境货品申报（仅询价）');
  await until(hasText('UPS 普通运价无需申报'));
  assert.equal(await evaluate(hasText('FedEx 跨境货品报价需要准确的')), false);
  await setInput('shipping-weight', '2');
  await click('查询运费');
  await until(hasText('UPS Saver'));
  assert.deepEqual(await evaluate('requests.at(-1).providers'), ['ups']);
  assert.equal(await evaluate('requests.at(-1).customsDeclaration??null'), null);
  await evaluate('window.disableTool()');
  await until(hasText('暂无已启用的工具'));
  assert.equal(await evaluate('!!document.querySelector("#shipping-country")'), false);
  console.info(
    'Tools: browser gate, country search, compact quote, partial failures, sandbox/currency and edit race verified.',
  );
} catch (error) {
  console.error(logs);
  throw error;
} finally {
  await browser?.close();
  vite?.kill();
  await rm(path, { force: true });
}
