// Isolated real-browser smoke for the legacy shipping rate trial; no live carrier/backend network.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { startIsolatedChromium } from './isolated-chromium.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const frontend = resolve(root, 'app/frontend');
const port = Number(process.env.GETRICH_SHIPPING_TRIAL_FIXTURE_PORT || 4195);
assert.ok(Number.isInteger(port) && port > 1024 && port !== 4178);
const origin = 'http://127.0.0.1:' + port;
const name = 'shipping-trial-fixture-' + process.pid + '.html';
const path = resolve(frontend, name);
let browser, vite;
let logs = '';
const fixture = `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module">
import React from 'react';
import {createRoot} from 'react-dom/client';
import {ThemeProvider} from 'next-themes';
import '/src/styles/index.css';
import {ShippingRateTrialButton} from '/src/features/integrations/ShippingSettingsDialogs.tsx';
import {setActiveCacheScope} from '/src/lib/query-client';
setActiveCacheScope({serverOrigin:location.origin,accountEmail:'fixture@example.test',dataSource:'live'});
const result={carriers:[{providerId:'ups',carrierName:'UPS',durationMs:20,success:true,warning:'Fixture UPS date note',quotes:[
{providerId:'ups',carrierName:'UPS',serviceName:'UPS Saver',currency:'USD',totalAmount:'20.00',isSandbox:true,deliveryDate:'2027-01-04',transitDays:'2',billedWeight:'3',billedWeightUnit:'kg',rateKind:'unexpected_vendor_value',surcharges:[]}
]}]};
window.requests=[];window.hold=false;
window.fetch=async(input,init)=>{
 const req=input instanceof Request?input:new Request(new URL(input,location.origin),init);
 const url=new URL(req.url);
 if(url.pathname==='/api/account/integrations/shipping/rates'){
  const body=await req.json();window.requests.push(body);
  if(window.hold)await new Promise(r=>{window.releaseQuote=r});
  if(body.providers?.includes('fedex')) return Response.json({carriers:[body.customsDeclaration ? {...result.carriers[0],providerId:'fedex',carrierName:'FedEx',quotes:[{...result.carriers[0].quotes[0],providerId:'fedex',carrierName:'FedEx',serviceName:'FedEx Priority'}]}:{providerId:'fedex',carrierName:'FedEx',durationMs:0,success:false,quotes:[],error:'Fixture FedEx requires customs'}]});
  return Response.json(result);
 }
 throw Error('Unmocked request '+url.pathname);
};
createRoot(document.getElementById('root')).render(React.createElement(ThemeProvider,{attribute:'class'},React.createElement(React.Fragment,null,React.createElement(ShippingRateTrialButton,{providerId:'ups',providerName:'UPS'}),React.createElement(ShippingRateTrialButton,{providerId:'fedex',providerName:'FedEx'}))));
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
  browser = await startIsolatedChromium({ prefix: 'getrich-shipping-trial-' });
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

  await until(hasText('试算'));
  await click('试算');
  await until(hasText('始发邮编'));
  assert.equal(await evaluate('!!document.getElementById("ship-origin-city")'), false);
  await click('更多始发地址字段');
  await click('更多目的地址字段');
  await until(hasText('始发城市'));
  assert.equal(await evaluate(hasText('跨境货品申报（仅询价）')), false);
  const country = async (id, query, code) => {
    await evaluate(
      `document.getElementById(${JSON.stringify(id)}).closest('[data-slot=input-group]').querySelector('[data-slot=combobox-clear]')?.click()`,
    );
    await until(`document.getElementById(${JSON.stringify(id)}).value===""`);
    await evaluate(`document.getElementById(${JSON.stringify(id)}).focus()`);
    await call('Input.insertText', { text: query });
    await until(
      `Array.from(document.querySelectorAll("[role=option]")).some(x=>x.textContent.trim().endsWith(${JSON.stringify(code)}))`,
    );
    await evaluate(
      `Array.from(document.querySelectorAll("[role=option]")).find(x=>x.textContent.trim().endsWith(${JSON.stringify(code)})).click()`,
    );
  };
  await setInput('ship-origin-city', 'Shenzhen');
  await setInput('ship-origin-state', 'GD');
  await setInput('ship-dest-city', 'Los Angeles');
  await setInput('ship-dest-state', 'CA');
  await click('查询报价');
  await until(hasText('UPS Saver'));
  await until(hasText('Fixture UPS date note'));
  await until(hasText('计费重量：3 kg'));
  await until(hasText('未标注价格类型'));
  assert.equal(await evaluate(hasText('unexpected_vendor_value')), false);
  assert.deepEqual(
    await evaluate(
      '({originCity:requests[0].originCity,originState:requests[0].originStateProvince,destCity:requests[0].destinationCity,destState:requests[0].destinationStateProvince,provider:requests[0].providers})',
    ),
    {
      originCity: 'Shenzhen',
      originState: 'GD',
      destCity: 'Los Angeles',
      destState: 'CA',
      provider: ['ups'],
    },
  );
  await country('ship-dest-country', 'Hong Kong', 'HK');
  await until('document.getElementById("ship-dest-city")?.value===""');
  assert.equal(await evaluate('!!document.getElementById("ship-dest-state")'), false);
  assert.equal(await evaluate('!!document.getElementById("ship-dest-postal")'), false);
  await setInput('ship-dest-city', 'Hong Kong');
  await evaluate('window.hold=true');
  await click('查询报价');
  await until('requests.length===2&&typeof releaseQuote==="function"');
  assert.equal(await evaluate('requests[1].destinationCountry'), 'HK');
  assert.equal(await evaluate('requests[1].destinationCity'), 'Hong Kong');
  assert.equal(await evaluate('requests[1].destinationPostalCode??null'), null);
  await setInput('ship-dest-city', 'Kowloon');
  await evaluate('releaseQuote();window.hold=false');
  await wait(200);
  assert.equal(await evaluate(hasText('UPS Saver')), false);
  assert.equal(
    await evaluate(
      'Array.from(document.querySelectorAll("button")).find(b=>b.textContent.trim()==="查询报价").disabled',
    ),
    false,
  );
  await click('查询报价');
  await until(hasText('UPS Saver'));
  await click('关闭');
  await evaluate(
    'Array.from(document.querySelectorAll("button")).filter(b=>b.textContent.trim()==="试算")[1].click()',
  );
  await until(hasText('更多条件：跨境货品申报'));
  await click('查询报价');
  await until(hasText('Fixture FedEx requires customs'));
  await click('更多条件：跨境货品申报（仅询价）');
  await setInput('trial-customs-description', 'Paper cards');
  await country('trial-customs-manufacture', 'China', 'CN');
  await setInput('trial-customs-quantity', '2');
  await setInput('trial-customs-netWeightKg', '1');
  await setInput('trial-customs-declaredValue', '20');
  await setInput('trial-customs-declaredCurrency', 'USD');
  await evaluate('document.getElementById("trial-customs-payer").click()');
  await until(
    'Array.from(document.querySelectorAll("[role=option]")).some(x=>x.textContent.trim()==="收件人")',
  );
  await evaluate(
    'Array.from(document.querySelectorAll("[role=option]")).find(x=>x.textContent.trim()==="收件人").click()',
  );
  await click('查询报价');
  await until(hasText('FedEx Priority'));
  assert.deepEqual(await evaluate('requests.at(-1).customsDeclaration'), {
    description: 'Paper cards',
    countryOfManufacture: 'CN',
    quantity: 2,
    netWeightKg: 1,
    declaredValue: 20,
    declaredCurrency: 'USD',
    dutiesPayer: 'recipient',
  });
  console.info(
    'Legacy shipping trial: country search, cleared address fields, city-only request, state codes, carrier warnings, billed weight, rate kind, stale request cancel and retry verified.',
  );
} catch (error) {
  console.error(logs);
  throw error;
} finally {
  await browser?.close();
  vite?.kill();
  await rm(path, { force: true });
}
