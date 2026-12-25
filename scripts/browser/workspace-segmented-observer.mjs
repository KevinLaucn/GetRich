import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { startIsolatedChromium } from './isolated-chromium.mjs';

const origin = new URL(process.env.GETRICH_PREVIEW_URL ?? 'http://127.0.0.1:4384');
assert.ok(['localhost', '127.0.0.1'].includes(origin.hostname), 'Use a loopback isolated test preview');
assert.notEqual(origin.port, '4178', 'Do not use the active development server');
const browser = await startIsolatedChromium({ prefix: 'getrich-segmented-ro-' });
try {
  const ws = browser.socket;
  let seq = 0;
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const read = ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.id !== id) return;
      ws.removeEventListener('message', read);
      msg.error ? reject(msg.error) : resolve(msg.result);
    };
    ws.addEventListener('message', read);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description);
    return result.result.value;
  };
  const check = async (expression) => {
    for (let i = 0; i < 150; i++) {
      if (await evaluate(expression)) return;
      await wait(60);
    }
    throw new Error('Not observed: ' + expression);
  };
  await call('Page.enable');
  await call('Network.enable');
  await call('Network.setBlockedURLs', { urls: [new URL('/api/*', origin).href, 'https://*/*'] });
  await call('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    localStorage.setItem('fcj-account-profile:dialog-test@example.test', '{"dataSource":"sample"}');
    const fetchOriginal = window.fetch;
    window.fetch = (input, options) => new URL(input instanceof Request ? input.url : input, location.origin).pathname === '/api/account/session'
      ? Promise.resolve(Response.json({email:'dialog-test@example.test',isSuperAdmin:false}))
      : fetchOriginal(input, options);
    sessionStorage.setItem('fcj-demo-session-v1','{"email":"dialog-test@example.test"}');
    window.segmentedObservers = { observe: 0, disconnect: 0 };
    const Native = window.ResizeObserver;
    window.ResizeObserver = class extends Native {
      observe(target, options) {
        if (target.matches('[aria-label="运营总览时间范围"]')) {
          this.isTestRail = true;
          window.segmentedObservers.observe++;
        }
        super.observe(target, options);
      }
      disconnect() {
        if (this.isTestRail) window.segmentedObservers.disconnect++;
        super.disconnect();
      }
    };
  })()` });
  await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await call('Page.navigate', { url: new URL('/app/home', origin).href });
  const rail = 'document.querySelector(\'[aria-label="运营总览时间范围"]\')';
  await check(`!!${rail}?.querySelector('.workspace-tab-indicator') && ${rail}.querySelectorAll('[data-glide-row]').length >= 2`);
  const geometry = `(() => {
    const node = ${rail};
    const selected = node.querySelector('[data-glide-row][aria-pressed="true"]') ?? node.querySelector('[data-glide-row][data-pressed]');
    const indicator = node.querySelector('.workspace-tab-indicator');
    if (!selected || !indicator) return null;
    const a = selected.getBoundingClientRect(), b = indicator.getBoundingClientRect();
    return { id: selected.dataset.glideRow, delta: Math.max(Math.abs(a.width-b.width),Math.abs(a.left-b.left),Math.abs(a.top-b.top),Math.abs(a.height-b.height)), x: a.left, width: a.width };
  })()`;
  const getGeometry = () => evaluate(geometry);
  await check(`(${geometry})?.delta < 1`);
  const before = await evaluate('window.segmentedObservers');
  assert.ok(before.observe > 0, 'Observe the actual shared segmented rail');
  const count = await evaluate(`${rail}.querySelectorAll('[data-glide-row]').length`);
  for (let i = 0; i < count; i++) {
    const expected = await evaluate(`${rail}.querySelectorAll('[data-glide-row]')[${i}].dataset.glideRow`);
    await evaluate(`${rail}.querySelectorAll('[data-glide-row]')[${i}].click()`);
    await check(`(${geometry})?.id === ${JSON.stringify(expected)} && (${geometry})?.delta < 1`);
  }
  const after = await evaluate('window.segmentedObservers');
  assert.deepEqual(after, before, 'Switching selection must not recreate resize observation');
  const start = await getGeometry();
  // Font metrics / labels can change the selected row geometry after mount.
  // Keep row observation so its indicator follows the actual dimensions.
  await evaluate(`${rail}.querySelector('[data-glide-row][aria-pressed="true"],[data-glide-row][data-pressed]').style.paddingInline = '64px'`);
  await check(`(${geometry})?.delta < 1 && Math.abs((${geometry})?.width - ${start.width}) > 5`);
  console.log(JSON.stringify({ ok: true, ranges: count, observerBefore: before, observerAfter: after, beforeResize: start, afterResize: await getGeometry() }));
} finally {
  await browser.close();
}
