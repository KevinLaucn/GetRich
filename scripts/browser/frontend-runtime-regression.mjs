import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { gzipSync, brotliCompressSync } from 'node:zlib';
import { startIsolatedChromium } from './isolated-chromium.mjs';
import { isAppPagePath } from '../../app/contracts/navigation/page-paths.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const directory = await mkdtemp(join(tmpdir(), 'getrich-runtime-regression-'));
const dist = join(directory, 'dist');
const email = 'runtime-regression@example.test';
const nav = (name) => '[data-slot="sidebar-inner"] button[aria-label="' + name + '"]';
const search = '[aria-label="搜索工作台"]';
const dialog = '[data-slot=dialog-content][data-open],[data-slot=sheet-content][data-open]';
const rounds = 20; // 100 real route transitions and 100 global-search open/close pairs.
const routes = [
  ['运营总览', '/app/home', 'button', '自定义首页'],
  ['邮件中心', '/app/mail', '.mx-row'],
  ['网站消息', '/app/chat', '.cx-row, .cx-entry'],
  ['任务', '/app/tasks', 'button', '新建待办'],
  ['设置', '/app/settings', '.workspace-nav-row[data-workspace-row=account]'],
];
let browser, server, build;
let permittedVault = false;
const requests = new Map();
const errors = [];
const blocked = [];
const failedAssets = [];
const timings = [];
const samples = [];
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
};

async function isolatedBuild() {
  const env = {
    ...process.env,
    FACAI_ACCOUNT_API_BUILD: '1',
    GETRICH_PRODUCTION_BUILD: '1',
    GETRICH_VAULT_PROTOTYPE: '0',
  };
  delete env.GETRICH_VAULT_SDK_WORKER_PATH;
  build = spawn(
    process.execPath,
    [join(root, 'node_modules/vite/bin/vite.js'), 'build', '--manifest', '--outDir', dist],
    { cwd: join(root, 'app/frontend'), env, stdio: ['ignore', 'inherit', 'inherit'] },
  );
  await new Promise((ok, fail) => {
    build.once('error', fail);
    build.once('exit', (code, signal) =>
      code === 0 ? ok() : fail(Error('isolated Vite build failed: ' + (signal ?? code))),
    );
  });
  build = null;
}

function record(map, key) {
  map.set(key, (map.get(key) ?? 0) + 1);
}
async function serve(req, res) {
  try {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    if (path.startsWith('/api/')) {
      record(requests, req.method + ' ' + path);
      const data =
        path === '/api/account/session' && req.method === 'GET'
          ? {
              email,
              isSuperAdmin: false,
              ...(permittedVault
                ? { vaultwardenOrigin: 'https://vault-fixture.example.test' }
                : {}),
            }
          : { error: 'not_found' };
      res.writeHead(data.email ? 200 : 404, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      return res.end(JSON.stringify(data));
    }
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(405);
      return res.end();
    }
    const target = isAppPagePath(path) ? join(dist, 'index.html') : resolve(dist, '.' + path);
    if (!target.startsWith(dist + '/')) {
      res.writeHead(403);
      return res.end();
    }
    const bytes = await readFile(target);
    res.writeHead(200, {
      'Content-Type': mime[extname(target)] ?? 'application/octet-stream',
      'Cache-Control': target.includes('/assets/')
        ? 'public,max-age=31536000,immutable'
        : 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : bytes);
  } catch {
    res.writeHead(404);
    res.end();
  }
}

async function assetStats() {
  const names = await readdir(join(dist, 'assets'));
  const compressed = new Map();
  function measureAsset(file) {
    if (!compressed.has(file))
      compressed.set(
        file,
        readFile(join(dist, file)).then((bytes) => ({
          file,
          raw: bytes.length,
          gzip: gzipSync(bytes).length,
          brotli: brotliCompressSync(bytes).length,
        })),
      );
    return compressed.get(file);
  }
  const stats = await Promise.all(
    names.filter((n) => /^index-.*\.(js|css)$/.test(n)).map((n) => measureAsset('assets/' + n)),
  );
  const fonts = [];
  for (const n of names.filter((n) => /\.(ttf|woff2?)$/.test(n)))
    fonts.push({ file: n, raw: (await stat(join(dist, 'assets', n))).size });
  const manifest = JSON.parse(await readFile(join(dist, '.vite', 'manifest.json'), 'utf8'));
  const visited = new Set(),
    files = new Set();
  function visit(key) {
    if (visited.has(key)) return;
    visited.add(key);
    const entry = manifest[key];
    assert.ok(entry, 'manifest import not found: ' + key);
    if (/\.(js|css)$/.test(entry.file)) files.add(entry.file);
    for (const css of entry.css ?? []) files.add(css);
    for (const dependency of entry.imports ?? []) visit(dependency);
  }
  const entries = Object.keys(manifest).filter((key) => manifest[key].isEntry);
  assert.ok(entries.length, 'production build manifest has an entry');
  for (const key of entries) visit(key);
  const closure = await Promise.all([...files].sort().map(measureAsset));
  function totals(list) {
    return list.reduce(
      (acc, item) => ({
        files: acc.files + 1,
        raw: acc.raw + item.raw,
        gzip: acc.gzip + item.gzip,
        brotli: acc.brotli + item.brotli,
      }),
      { files: 0, raw: 0, gzip: 0, brotli: 0 },
    );
  }
  return {
    entryNamedFiles: stats,
    entryStaticClosure: {
      entries,
      files: closure,
      js: totals(closure.filter((item) => item.file.endsWith('.js'))),
      css: totals(closure.filter((item) => item.file.endsWith('.css'))),
    },
    fonts,
  };
}

try {
  await isolatedBuild();
  const assets = await assetStats();
  server = createServer(serve);
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', ok);
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await startIsolatedChromium({ prefix: 'getrich-runtime-regression-' });
  const ws = browser.socket;
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id && pending.has(msg.id)) {
      const { ok, fail, timer } = pending.get(msg.id);
      clearTimeout(timer);
      pending.delete(msg.id);
      return msg.error ? fail(Error(msg.error.message)) : ok(msg.result);
    }
    if (msg.method === 'Runtime.exceptionThrown')
      errors.push(
        msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text,
      );
    if (
      msg.method === 'Network.responseReceived' &&
      msg.params.response.status >= 400 &&
      msg.params.response.url.startsWith(origin + '/assets/')
    )
      failedAssets.push([msg.params.response.status, msg.params.response.url]);
    if (msg.method === 'Fetch.requestPaused') {
      const { requestId, request } = msg.params;
      const allowed =
        request.url.startsWith(origin + '/') ||
        request.url.startsWith('data:') ||
        request.url.startsWith('blob:' + origin + '/');
      if (!allowed) blocked.push(request.url);
      void call(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest', {
        requestId,
        ...(allowed ? {} : { errorReason: 'BlockedByClient' }),
      }).catch((error) => {
        if (!/Invalid InterceptionId|Invalid requestId/.test(error.message))
          errors.push('Fixture interception: ' + error.message);
      });
    }
  });
  function call(method, params = {}) {
    return new Promise((ok, fail) => {
      const seq = ++id;
      const timer = setTimeout(() => {
        pending.delete(seq);
        fail(Error(method + ' timed out'));
      }, 15000);
      pending.set(seq, { ok, fail, timer });
      ws.send(JSON.stringify({ id: seq, method, params }));
    });
  }
  const evalJs = async (expression) => {
    const result = await call('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails)
      throw Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  function query(selector, text) {
    return text
      ? '[...document.querySelectorAll(' +
          JSON.stringify(selector) +
          ')].find(e=>e.getClientRects().length&&e.textContent.trim()===' +
          JSON.stringify(text) +
          ')'
      : 'document.querySelector(' + JSON.stringify(selector) + ')';
  }
  async function until(expression, returnValue = false) {
    const start = performance.now();
    do {
      const result = await evalJs(returnValue ? expression : 'Boolean(' + expression + ')').catch(() => false);
      if (result) return result;
      await wait(35);
    } while (performance.now() - start < 10000);
    throw Error(
      'Not observed: ' +
        expression +
        '; ' +
        (await evalJs('location.pathname+" "+document.body.innerText.slice(0,200)').catch(
          () => '(document unavailable)',
        )),
    );
  }
  async function pointer(selector, text) {
    const target = query(selector, text);
    // The closing modal can both intercept clicks and temporarily move the
    // underlying toolbar. Dispatch at the point that actually passed hit testing.
    const point = await until(`(() => {
      const e = ${target};
      if (!e?.getClientRects().length) return false;
      e.scrollIntoView({block:"nearest", inline:"nearest"});
      const r = e.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      return e.contains(document.elementFromPoint(x, y)) && {x, y};
    })()`, true);
    await call('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      ...point,
      button: 'left',
      clickCount: 1,
    });
    await call('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      ...point,
      button: 'left',
      clickCount: 1,
    });
  }
  async function escape() {
    await call('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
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
  }
  async function openClose(trigger, popup, text) {
    await pointer(trigger, text);
    await until(query(popup));
    // A stationary pointer over the search trigger reopens its tooltip
    // when focus returns, covering the adjacent new-task button.
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 720, y: 450 });
    await escape();
    await until('!' + query(popup));
  }
  async function route(item) {
    const [label, path, selector, text] = item;
    const start = performance.now();
    await pointer(nav(label));
    const match =
      path === '/app/settings'
        ? 'location.pathname.startsWith("/app/settings")'
        : 'location.pathname===' + JSON.stringify(path);
    await until(
      match +
        ' && !!(' +
        query(selector, text) +
        ') && !document.querySelector("[aria-label=正在加载页面]")',
    );
    timings.push({ route: path, ms: Math.round(performance.now() - start) });
  }
  await call('Runtime.enable');
  await call('Page.enable');
  await call('Network.enable');
  await call('Performance.enable');
  await call('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  await call('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await call('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
    localStorage.setItem('fcj-account-profile:${email}', '{"dataSource":"sample"}');
    // Observe outstanding callbacks without holding callbacks or DOM objects alive.
    const intervals=new Set(), timeouts=new Set(), workers=new Set();let workerCreated=0;
    const si=window.setInterval, ci=window.clearInterval, st=window.setTimeout, ct=window.clearTimeout;
    window.setInterval=function(f,...args){const id=si.call(this,f,...args);intervals.add(id);return id;};
    window.setTimeout=function(f,...args){if(typeof f!=='function')return st.call(this,f,...args);let id;
      id=st.call(this,function(...values){timeouts.delete(id);return f.apply(this,values);},...args);timeouts.add(id);return id;};
    window.clearTimeout=function(id){timeouts.delete(id);intervals.delete(id);return ct.call(this,id);};
    window.clearInterval=function(id){intervals.delete(id);timeouts.delete(id);return ci.call(this,id);};
    const workerIds=new WeakMap();const W=window.Worker, terminate=W.prototype.terminate;
    W.prototype.terminate=function(){workers.delete(workerIds.get(this));return terminate.call(this);};
    window.Worker=new Proxy(W,{construct(target,args,newTarget){const instance=Reflect.construct(target,args,newTarget);
      workerIds.set(instance,++workerCreated);workers.add(workerCreated);return instance;}});
    let longTaskCount=0,longTaskDuration=0,longTaskMax=0;
    const longTasksSupported=PerformanceObserver.supportedEntryTypes.includes('longtask');
    if(longTasksSupported)new PerformanceObserver(list=>{for(const entry of list.getEntries()){
      longTaskCount++;longTaskDuration+=entry.duration;longTaskMax=Math.max(longTaskMax,entry.duration);
    }}).observe({type:'longtask'});
    window.__runtimeAuditResetLongTasks=()=>{longTaskCount=longTaskDuration=longTaskMax=0;};
    window.__runtimeAudit=()=>({intervals:intervals.size,timeouts:timeouts.size,workers:workers.size,workerCreated,documentNodes:document.querySelectorAll('*').length,
      longTasksSupported,longTaskCount,longTaskDurationMs:Math.round(longTaskDuration),longTaskMaxMs:Math.round(longTaskMax)});
  })();`,
  });
  await call('Page.navigate', { url: origin + '/app/tools/vault' });
  await until('location.pathname==="/app/home" && !!' + query(nav('运营总览')));
  assert.equal(await evalJs('!!' + query(nav('保险库'))), false, 'unauthorized Vault rail hidden');
  assert.equal(
    await evalJs('__runtimeAudit().workerCreated'),
    0,
    'disabled Vault must not start a Worker',
  );
  // Simulate enabling a capability through a fresh authoritative session. It is a
  // synthetic cross-origin endpoint; the production web build must not start
  // a native Worker for that unsupported external address.
  permittedVault = true;
  await call('Page.reload', { ignoreCache: true });
  await until(query(nav('工具')));
  assert.equal(await evalJs('!!' + query(nav('保险库'))), false, 'no standalone Vault rail');
  await pointer(nav('工具'));
  const vaultCard = 'main button[aria-label="打开保险箱"]';
  await until(query(vaultCard));
  await pointer(vaultCard);
  await until(
    'location.pathname==="/app/tools/vault" && document.body.innerText.includes("密码保险库") && document.body.innerText.includes("此服务地址暂不支持原生密码管理")',
  );
  assert.equal(
    await evalJs('__runtimeAudit().workerCreated'),
    0,
    'unsupported external Vault address must not start the native worker',
  );
  assert.equal(
    await evalJs(query('a[href="https://vault-fixture.example.test/"]') + '?.textContent.trim()'),
    '官方 Web',
    'unsupported external service must expose only the official Web link',
  );
  await pointer(nav('运营总览'));
  await until(
    'location.pathname==="/app/home" && !document.body.innerText.includes("此服务地址暂不支持原生密码管理")',
  );
  // Remove the capability, verify fresh authoritative state, then use a single
  // document for the stress phase (never reload to hide leaked state).
  permittedVault = false;
  await call('Page.reload', { ignoreCache: true });
  await until(query(nav('运营总览')) + ' && !' + query(nav('工具')) + ' && !' + query(nav('保险库')));
  await until(query('button', '自定义首页'));
  const documentEpoch = await evalJs('performance.timeOrigin');
  async function snapshot(round) {
    await wait(350); // settle transitions (not a performance assertion).
    await call('HeapProfiler.collectGarbage');
    await call('HeapProfiler.collectGarbage');
    const dom = await call('Memory.getDOMCounters');
    const heap = await call('Runtime.getHeapUsage');
    const instrument = await evalJs('__runtimeAudit()');
    assert.equal(
      await evalJs('performance.timeOrigin'),
      documentEpoch,
      'stress loop must use one document',
    );
    assert.equal(
      await evalJs('!!' + query(dialog)),
      false,
      'no open workspace modal after closing',
    );
    assert.equal(instrument.workerCreated, 0, 'disabled feature must never construct a Worker');
    const sample = { round, ...dom, ...heap, ...instrument };
    samples.push(sample);
    console.log(JSON.stringify({ sample }));
  }
  // Warm every route and modal before assessing retained state; only subsequent
  // complete identical rounds are compared, not first-use lazy chunk costs.
  const sequence = [...routes.slice(1), routes[0]];
  async function exerciseRound() {
    for (const item of sequence) {
      await route(item);
      await openClose(nav('全局搜索'), search);
      if (item[0] === '邮件中心') {
        await openClose('.mx-write', '.mx-mail-compose-dialog[data-open]');
        await pointer('.mx-row');
        await until(query('.mx-thread-letter'));
      } else if (item[0] === '网站消息') {
        await pointer('.cx-entry, .cx-row');
        await until(query('.cx-thread'));
      } else if (item[0] === '任务') {
        await openClose('button', dialog, '新建待办');
      } else if (item[0] === '运营总览') {
        await openClose('button', dialog, '自定义首页');
      }
    }
  }
  await exerciseRound();
  await exerciseRound();
  timings.length = 0;
  await evalJs('__runtimeAuditResetLongTasks()');
  await snapshot(0);
  for (let round = 1; round <= rounds; round++) {
    await exerciseRound();
    if (round % 5 === 0) await snapshot(round);
  }
  const results = Object.fromEntries(
    routes.map(([, path]) => {
      const values = timings
        .filter((t) => t.route === path)
        .map((t) => t.ms)
        .sort((a, b) => a - b);
      return [
        path,
        {
          count: values.length,
          p50: values[Math.ceil(values.length * 0.5) - 1],
          p95: values[Math.ceil(values.length * 0.95) - 1],
          max: values.at(-1),
        },
      ];
    }),
  );
  // A repeatable interval accumulating after every identical round is not
  // expected. Heap/DOM/listener GC measurements are reported, not assigned
  // arbitrary machine-dependent byte or latency budgets.
  const leaks = samples.slice(1).map((s, i) => s.intervals - samples[i].intervals);
  const repeatedIntervalLeak = leaks.every((d) => d >= 5);
  console.log(
    JSON.stringify(
      {
        summary: {
          rounds,
          routeTransitions: rounds * routes.length,
          globalModalPairs: rounds * routes.length,
          routeTimingsMs: results,
          assets,
          samples,
          errors,
          failedAssets,
          blocked,
          fixtureRequests: Object.fromEntries(requests),
          repeatedIntervalLeak,
        },
      },
      null,
      2,
    ),
  );
  assert.equal(
    repeatedIntervalLeak,
    false,
    'active intervals accumulate at least one per identical cycle',
  );
  assert.deepEqual(errors, [], 'unexpected browser exceptions');
  assert.deepEqual(failedAssets, [], 'asset requests failed');
  assert.ok(
    [...requests.keys()].every((key) => key.startsWith('GET ')),
    'sample UI smoke must not perform API writes',
  );
} finally {
  build?.kill('SIGTERM');
  await browser?.close();
  if (server) await new Promise((ok) => server.close(ok));
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
