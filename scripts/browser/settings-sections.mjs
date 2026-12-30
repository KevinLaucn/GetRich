import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { startIsolatedChromium } from './isolated-chromium.mjs';
import { assertCenteredContent } from './workspace-content-layout.mjs';
import { isNavigationContextError, navigateDocument } from './document-ready.mjs';
import { extname, join, resolve, sep } from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const desktopAccountOnly = process.argv.includes('--desktop-account-only');
const desktopStartup = process.argv.includes('--desktop-startup-only');
const desktopSyncOnly = process.argv.includes('--desktop-sync-only');
const desktopStorageOnly = process.argv.includes('--desktop-storage-only');
const webAccountOnly = process.argv.includes('--web-account-only');
const startupOnly = process.argv.includes('--startup-only') || process.argv.includes('--signin-assets');
const routeRecovery = process.argv.includes('--route-recovery');
const pageLoadingOnly = process.argv.includes('--page-loading-only');
const shellRecovery = process.argv.includes('--shell-recovery');
const signinAssets = process.argv.includes('--signin-assets');
const assistantIsolation = process.argv.includes('--assistant-isolation');

const shippingToolsOnly = process.argv.includes('--shipping-tools-only');
const webdavOnly = process.argv.includes('--webdav-only');
const vaultwardenOnly = process.argv.includes('--vaultwarden-only');
const vaultwardenDialogOnly = process.argv.includes('--vaultwarden-dialog-only');
const labelsDialogOnly = process.argv.includes('--labels-dialog-only');
const accountOnly = desktopAccountOnly || desktopStartup || webAccountOnly;
const testDesktopDefault = desktopAccountOnly && process.env.GETRICH_DESKTOP_UNFLAGGED !== '1';
let suppliedUrl = process.env.GETRICH_PREVIEW_URL;
let embeddedPreview;
if (routeRecovery || shellRecovery || signinAssets || assistantIsolation) {
  assert.ok(webAccountOnly && suppliedUrl, 'Run against an isolated Vite account fixture on another loopback port');
}
if (accountOnly && !suppliedUrl) {
  // CI serves the exact dist emitted by Tauri's beforeBuildCommand, not an
  // account-API-enabled development preview. No real backend is contacted.
  const root = resolve(process.env.GETRICH_DESKTOP_DIST ||
    fileURLToPath(new URL('../../dist/', import.meta.url)));
  const index = await readFile(join(root, 'index.html'));
  const mime = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2', '.wasm': 'application/wasm' };
  embeddedPreview = createServer(async (req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (path.startsWith('/api/')) { res.writeHead(503).end(); return; }
    const target = resolve(root, '.' + path);
    if (!target.startsWith(root + sep) && target !== root) { res.writeHead(403).end(); return; }
    try {
      const bytes = await readFile(target);
      res.writeHead(200, { 'content-type': mime[extname(target)] || 'application/octet-stream' }).end(bytes);
    } catch {
      if (path.startsWith('/assets/')) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      // Reproduce the signed-run failure: the browser commits a new document
      // while its body is still unavailable. Only the isolated member fixture
      // streams the head first; the actual product HTML and assertions stay intact.
      const body = index.indexOf('<body');
      if (new URL(req.url, 'http://localhost').searchParams.has('member') && body > 0) {
        res.write(index.subarray(0, body));
        await wait(350);
        res.end(index.subarray(body));
        return;
      }
      res.end(index);
    }
  });
  await new Promise((ok, fail) => embeddedPreview.once('error', fail).listen(0, '127.0.0.1', ok));
  suppliedUrl = 'http://127.0.0.1:' + embeddedPreview.address().port;
}
assert.ok(suppliedUrl, 'Specify an isolated account-API Vite preview with GETRICH_PREVIEW_URL');
const { origin, hostname, port } = new URL(suppliedUrl);
assert.ok(['127.0.0.1', 'localhost'].includes(hostname) && port && port !== '4178');
let browser;
try {
  browser = await startIsolatedChromium({ prefix: 'getrich-settings-routes-' });
  const { socket } = browser;
  let nextId = 0;
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timeout = AbortSignal.timeout(6000);
    timeout.addEventListener('abort', () => reject(timeout.reason), { once: true });
    const onMessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.id !== id) return;
      socket.removeEventListener('message', onMessage);
      if (message.error) reject(Error(message.error.message));
      else resolve(message.result);
    };
    socket.addEventListener('message', onMessage, { signal: timeout });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description ?? expression);
    return result.result.value;
  };
  async function until(expression) {
    for (let i = 0; i < 200; i++) {
      try {
        if (await evaluate(expression)) return;
      } catch (error) {
        // Page.reload may briefly invalidate the previous execution context.
        if (!isNavigationContextError(error)) throw error;
      }
      await wait(50);
    }
    assert.fail('not observed: ' + expression + ' / ' +
      JSON.stringify(await evaluate('({ requests: window.settingsRequests, page: document.body?.innerText.slice(-1000) })')));
  }

  await call('Page.enable');
  if(assistantIsolation){await call('Runtime.enable');socket.addEventListener('message',({data})=>{const m=JSON.parse(data);if(m.method==='Runtime.exceptionThrown')console.info('BROWSER_FIXTURE_ERROR',m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text);});}
  await call('Network.enable');
  await call('Network.setBlockedURLs', { urls: [origin + '/api/*', 'https://*/*'] });
  if (accountOnly || desktopStorageOnly) {
    // Exercise Windows in both modes so browser sessions keep the regular navigation sizes.
    await call('Emulation.setUserAgentOverride', {
      userAgent: (await evaluate('navigator.userAgent')).replace(/\([^)]+\)/, '(Windows NT 10.0; Win64; x64)'),
    });
  }
  const measureOnly = process.env.GETRICH_SETTINGS_MEASURE_ONLY === '1';
  await call('Page.addScriptToEvaluateOnNewDocument', { source: `{
    // In Vite development the initial module graph can exceed Chromium's default 250 resource entries.
    performance.setResourceTimingBufferSize(5000);
    const email = 'settings-sections@example.test';
    const server = 'https://settings.example.test';
    const isDesktop = new URL(location.href).searchParams.has('desktop');
    const fixtureTheme = new URL(location.href).searchParams.get('label-theme');
    if (fixtureTheme) localStorage.setItem('fcj-ui-theme', fixtureTheme);
    if (!${testDesktopDefault} || ${vaultwardenOnly}) localStorage.setItem('fcj-account-profile:' + email, JSON.stringify({ dataSource: ${assistantIsolation} ? 'sample' : 'live' }));
    if (${assistantIsolation}) {
      const counts=window.fixtureReactCommits={};
      window.__REACT_DEVTOOLS_GLOBAL_HOOK__={
        renderers:new Map(),supportsFiber:true,inject(renderer){this.renderers.set(1,renderer);return 1;},
        onCommitFiberRoot(_id,root){
          const visit=node=>{if(!node)return;const name=node.type?.name;
            if(name&&node.flags&1)counts[name]=(counts[name]||0)+1;
            visit(node.child);visit(node.sibling);
          };visit(root.current);
        },onCommitFiberUnmount(){}
      };
    }
    const realFetch = window.fetch;
    const requests = window.settingsRequests = [];
    const preferenceWrites = window.settingsPreferenceWrites = [];
    const nativeReads = window.settingsNativeReads = [];
    const startup = new URL(location.href).searchParams.get('startup');
    if (${desktopStartup}) {
      localStorage.setItem('fcj-account-profile:' + email, JSON.stringify({ dataSource:'live', landing:'tasks' }));
      const trace = window.startupTrace = [];
      new MutationObserver(() => {
        const view = document.querySelector('[data-slot="sign-in"]') ? 'login'
          : document.querySelector('[data-slot="sidebar-wrapper"]') ? 'workspace'
          : document.querySelector('main[data-slot="page-loading"]') ? 'loading' : null;
        if (view && trace.at(-1)?.view !== view) trace.push({view, ms:Math.round(performance.now()), path:location.pathname});
      }).observe(document,{childList:true,subtree:true});
    }
    const crmQueries = window.fixtureCrmQueries = [];

    const fixtureSettings = window.fixtureDesktopSettings = {
      launchAtStartup: false, minimizeToTrayOnClose: true, restoreWindowOnStartup: true,
      syncMode: 'smart', syncHistoryRange: 'days90', updateChannel: 'stable', attachmentCacheLimitMb: 1024,
    };
    const isMember = new URL(location.href).searchParams.has('member');
    window.fixtureVaultwardenExternal = [];
    window.fixtureOpenedVault = [];
    window.fixtureVaultwardenOrigin = new URL(location.href).searchParams.has('vault-enabled') ? 'https://vault.example.test' : null;
    const settingsUnavailable = new URL(location.href).searchParams.has('prefs-unavailable');
    const settingsWriteDenied = new URL(location.href).searchParams.has('prefs-write-denied');
    const prefs = JSON.parse(sessionStorage.getItem('fixture-mail-preferences') || 'null') || {
      browserNotificationsEnabled: false, chatNotificationsEnabled: true,
      mailAutoArchiveOnSend: false, mailBlockTrackersEnabled: false, mailBlockedSenders: [],
      mailDefaultReplyMode: 'replyAll', mailDefaultSendAccount: 'primary',
      mailNotificationPreview: true, mailNotificationScope: 'all', mailNotificationSound: false,
      mailNotificationsEnabled: false, mailOpenTrackingEnabled: true,
      mailRemoteImagesEnabled: false, mailRemoteImagesMode: 'never', mailUndoSendSeconds: 10,
      quietHoursEnabled: false, quietHoursEnd: '08:00', quietHoursStart: '22:00',
    };
    const hasCarrier = new URL(location.href).searchParams.has('carrier');
    const allCarriers = new URL(location.href).searchParams.get('carrier') === 'all';
    const shippingEnabled = allCarriers && new URL(location.href).searchParams.has('shipping-enabled');
    const webdavEnabled = new URL(location.href).searchParams.has('webdav-enabled');
    const hasR2 = !new URL(location.href).searchParams.has('r2-missing');
    const r2Healthy = hasR2 && !new URL(location.href).searchParams.has('r2-unhealthy');
    window.fixtureShippingSettings = {
      enabled:shippingEnabled, available:hasCarrier, effectiveEnabled:shippingEnabled, canManage:!isMember,
      originCountry:allCarriers?'CN':null, originPostalCode:allCarriers?'528000':null, originCity:allCarriers?'Foshan':null, originStateProvince:allCarriers?'GD':null, revision:null,
      availableProviders:allCarriers ? [{providerId:'fedex',carrierName:'FedEx',environment:'production'},{providerId:'ups',carrierName:'UPS',environment:'production'},{providerId:'yuntu',carrierName:'云途',environment:'production'}] : hasCarrier ? [{providerId:'fedex',carrierName:'FedEx',environment:'production'}] : [],
    };
    window.fixtureWebDavSettings = {
      enabled: webdavEnabled,
      available: r2Healthy,
      effectiveEnabled: webdavEnabled && r2Healthy,
      r2Configured: hasR2,
      storageState: !hasR2 ? 'not_configured' : r2Healthy ? 'healthy' : 'unreachable',
      storageMessage: !hasR2 ? '尚未配置 Cloudflare R2 私有存储环境变量。' : r2Healthy ? null : 'Cloudflare R2 存储不可达',
      canManage: !isMember,
      serviceUrl: location.origin + '/dav/',
      usedBytes: 131072,
      quotaBytes: 1073741824,
      activeCredentialCount: 0,
      lastAccessedAt: null,
      lastErrorSummary: null,
      lastErrorAt: null,
      checkedAt: new Date().toISOString(),
      revision: null,
    };
    window.fixtureWebDavFolders = ['Tampermonkey', 'Clash'];
    window.fixtureWebDavFiles = [
      { name: 'scripts.json', path: '/Tampermonkey/scripts.json', kind: 'file', sizeBytes: 131072, modifiedAt: '2026-12-28T05:28:00Z', mimeType: 'application/json', etag: 'tm-1' },
    ];
    window.fixtureWebDavCredentials = [];
    window.fixtureWebDavActivities = [
      { id: '1', appName: 'Tampermonkey', method: 'PUT', requestPath: '/Tampermonkey/scripts.json', occurredAt: '2026-12-28T05:28:00Z', statusCode: 201, outcome: 'succeeded', errorSummary: null, byteSize: 131072 },
    ];
    const fixtures = {
      '/api/account/session': { email, isSuperAdmin: !isMember },
      '/api/account/mail-preferences': ${accountOnly} ? prefs : {},
      '/api/account/labels': {items: Array.from({length: Number(new URL(location.href).searchParams.get('label-count') || 6)}, (_, i) => ({
        id: '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
        code: 'fixture-' + i, name: '标签 ' + (i + 1), colorToken: 'blue', isPreset: true, sortOrder: i,
      }))},
      '/api/account/crm/snapshot': {companies: [], contacts: [], levels: [], sources: [
        {id: '00000000-0000-4000-8000-000000000099', code:'fixture-source', name:'测试来源',isPreset:true,sortOrder:10},
      ]},
      '/api/account/agent/providers': { items: [] },
      '/api/account/agent/preferences': {},
      '/api/account/agent/sessions': { items: [], hasMore: false, nextCursor: null },
      '/api/account/integrations/lifecycle': { integrations: [] },
      '/api/account/integrations/vaultwarden': { revision: null, origin: 'https://'+'a'.repeat(55)+'.example.test', enabled: false, verifiedVersion: null, hasPassword:false },
      '/api/account/integrations/vaultwarden/test': { origin: 'https://'+'a'.repeat(55)+'.example.test', version: '1.38.0' },
      '/api/account/integrations/frankfurter': { enabled: false },
      '/api/account/integrations/zernio/status': { state: 'not_configured' },
      '/api/integrations/gmail': { configured: false, enabled: true, syncEnabled: true, pubsubEnabled: false, trackingEnabled: true, clientId: '', hasClientSecret: false },
      '/api/mail/accounts': { accounts: [] },
      '/api/integrations/gmail/status': { configured: null, callbackUrl: '', managed: true, trackingAvailable: true },
    };
    const labelPath = '/api/account/labels';
    const labels = window.fixtureLabels = fixtures[labelPath].items;
    window.fixtureLabelWrites = [];
    const fixtureFor = (path) => path === '/api/account/tools/settings' ? {status:200,body:window.fixtureShippingSettings} : path === '/api/account/webdav/settings' ? {status:200,body:window.fixtureWebDavSettings} : path === '/api/account/integrations/vaultwarden/test' && window.fixtureVaultwardenProbeError
      ? {status:400, body:{error:window.fixtureVaultwardenProbeError}}
      : path === '/api/account/session' && window.fixtureVaultwardenOrigin
      ? { status: 200, body: {...fixtures[path], vaultwardenOrigin: window.fixtureVaultwardenOrigin} }
      : Object.hasOwn(fixtures, path)
      ? { status: 200, body: fixtures[path] }
      : { status: 404, body: { error: 'settings_fixture_unavailable' } };
    window.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return realFetch(input, init);
      requests.push(url.pathname);
      if (${webAccountOnly} && request.method !== 'GET' &&
          (url.pathname === labelPath || url.pathname.startsWith(labelPath + '/'))) {
        const id = url.pathname.slice(labelPath.length + 1);
        const body = request.body ? await request.json() : {};
        window.fixtureLabelWrites.push({ method: request.method, id, body });
        if (request.method === 'POST' && id === 'reorder') {
          for (const [i, key] of body.ids.entries()) {
            const label = labels.find(item => item.id === key);
            if (label) label.sortOrder = (i + 1) * 10;
          }
          labels.sort((a, b) => a.sortOrder - b.sortOrder);
          return Response.json({});
        }
        if (request.method === 'POST' && !id) {
          if (body.name === window.fixtureFailLabel) {
            window.fixtureFailLabel = null;
            return Response.json({ error: 'label_name_duplicate' }, { status: 409 });
          }
          const created = { ...body, id: crypto.randomUUID(), code: crypto.randomUUID(),
            isPreset: false, sortOrder: (labels.at(-1)?.sortOrder ?? 0) + 10 };
          labels.push(created);
          return Response.json(created, { status: 201 });
        }
        const index = labels.findIndex(item => item.id === id);
        if (index === -1) return Response.json({ error: 'label_not_found' }, { status: 404 });
        if (request.method === 'DELETE') {
          labels.splice(index, 1);
          window.fixtureAfterLabelDelete?.();
          return Response.json({});
        }
        if (request.method === 'PATCH') {
          for (const [key, value] of Object.entries(body)) if (value != null) labels[index][key] = value;
          return Response.json(labels[index]);
        }
      }
      if (${startupOnly} && url.pathname === '/api/account/session') {
        const status = await new Promise(resolve => { window.releaseFixtureSession = resolve; });
        if (status === 401) return Response.json({error:'unauthorized'}, {status:401});
      }
      if (${webAccountOnly} && url.pathname === '/api/account/mail-preferences') {
        if (settingsUnavailable) return Response.json({error:'database_unavailable'}, {status:503});
        if (request.method === 'PATCH') {
          const patch = await request.json();
          preferenceWrites.push(patch);
          if (settingsWriteDenied) return Response.json({error:'forbidden'}, {status:403});
          Object.assign(prefs, patch);
          sessionStorage.setItem('fixture-mail-preferences', JSON.stringify(prefs));
        }
      }
      if (url.pathname === '/api/account/crm/search') {
        const term = url.searchParams.get('q');
        crmQueries.push(term);
        if (term === '延迟') return new Promise((resolve, reject) => {
          request.signal.addEventListener('abort', () => {
            window.fixtureCrmAborted = true;
            reject(request.signal.reason);
          }, {once:true});
        });
        if (term === '错误') return Promise.resolve(Response.json({ error: 'crm_database_unavailable' }, { status: 503 }));
        return Promise.resolve(Response.json({items: term === '包装' ? [{
          id: '00000000-0000-4000-8000-000000000099', name: '测试包装公司', type: 'company',
        }] : []}));
      }
      if (url.pathname==='/api/account/integrations/vaultwarden' && request.method==='PUT' && window.fixtureVaultwardenSave) {
        const submitted=await request.json();
        window.fixtureVaultwardenSavedBody=submitted;
        return Response.json({revision:'fixture-revision',origin:submitted.origin.endsWith('/')?submitted.origin.slice(0,-1):submitted.origin,enabled:submitted.enabled,verifiedVersion:'1.38.0',hasPassword:false});
      }
      if (url.pathname === '/api/account/tools/settings' && request.method === 'PATCH') {
        const body = await request.json();
        const previous = window.fixtureShippingSettings;
        if (!previous.canManage || (body.enabled && (!previous.available || !body.originCountry))) return Response.json({error:'forbidden'},{status:403});
        if (body.revision !== previous.revision) return Response.json({error:'configuration_changed'},{status:409});
        if (window.fixtureShippingWriteFailure) return Response.json({error:'storage_unavailable'},{status:503});
        window.fixtureShippingSettings = {...previous,...body,effectiveEnabled:body.enabled&&previous.available,revision: String(Number(previous.revision ?? 0)+1)};
        return Response.json(window.fixtureShippingSettings);
      }
      if (url.pathname === '/api/account/webdav/settings' && request.method === 'PATCH') {
        const body = await request.json();
        const previous = window.fixtureWebDavSettings;
        if (!previous.canManage) return Response.json({error:'forbidden'},{status:403});
        if (body.enabled && (!previous.r2Configured || previous.storageState !== 'healthy')) return Response.json({error:'webdav_r2_unavailable'},{status:503});
        if (body.revision !== previous.revision) return Response.json({error:'configuration_changed'},{status:409});
        if (window.fixtureWebDavWriteFailure) return Response.json({error:'storage_unavailable'},{status:503});
        window.fixtureWebDavSettings = {
          ...previous,
          enabled: body.enabled,
          effectiveEnabled: body.enabled && previous.r2Configured && previous.storageState === 'healthy',
          revision: String(Number(previous.revision ?? 0) + 1),
        };
        return Response.json(window.fixtureWebDavSettings);
      }
      if (url.pathname.startsWith('/api/account/webdav/') && url.pathname !== '/api/account/webdav/settings') {
        if (!window.fixtureWebDavSettings.effectiveEnabled) {
          return Response.json({ error: 'webdav_disabled' }, { status: 403 });
        }
        if (url.pathname === '/api/account/webdav/files' && request.method === 'GET') {
          const curPath = url.searchParams.get('path') || '/';
          const search = (url.searchParams.get('search') || '').trim().toLowerCase();
          const folderItems = curPath === '/'
            ? window.fixtureWebDavFolders.map((name) => ({
                name, path: '/' + name, kind: 'folder', sizeBytes: 0, modifiedAt: '2026-12-28T05:28:00Z', mimeType: null, etag: null,
              }))
            : [];
          const fileItems = window.fixtureWebDavFiles.filter((f) => {
            const idx = f.path.lastIndexOf('/');
            const parent = idx <= 0 ? '/' : f.path.slice(0, idx);
            return parent === curPath;
          });
          const items = [...folderItems, ...fileItems].filter((item) => !search || item.name.toLowerCase().includes(search));
          const breadcrumbs = curPath === '/'
            ? [{ name: '根目录', path: '/' }]
            : [{ name: '根目录', path: '/' }, { name: curPath.slice(1), path: curPath }];
          return Response.json({
            currentPath: curPath,
            breadcrumbs,
            items,
            folderCount: items.filter((i) => i.kind === 'folder').length,
            fileCount: items.filter((i) => i.kind === 'file').length,
            usedBytes: window.fixtureWebDavSettings.usedBytes,
            quotaBytes: window.fixtureWebDavSettings.quotaBytes,
          });
        }
        if (url.pathname === '/api/account/webdav/folders' && request.method === 'POST') {
          const body = await request.json();
          const clean = String(body.name || '').trim();
          if (!window.fixtureWebDavFolders.includes(clean)) window.fixtureWebDavFolders.push(clean);
          return Response.json({
            name: clean, path: '/' + clean, kind: 'folder', sizeBytes: 0, modifiedAt: new Date().toISOString(), mimeType: null, etag: null,
          }, { status: 201 });
        }
        if (url.pathname === '/api/account/webdav/credentials' && request.method === 'GET') {
          return Response.json({ items: window.fixtureWebDavCredentials });
        }
        if (url.pathname === '/api/account/webdav/credentials' && request.method === 'POST') {
          const body = await request.json();
          const id = 'cred-' + (window.fixtureWebDavCredentials.length + 1);
          const rootPath = body.rootPath || '/';
          const cleanRoot = rootPath.split('/').filter(Boolean).join('/');
          if (cleanRoot && !window.fixtureWebDavFolders.includes(cleanRoot)) {
            if (body.createDirectory) window.fixtureWebDavFolders.push(cleanRoot);
          }
          const cred = {
            id,
            appName: body.appName,
            username: body.username || body.appName.trim().toLowerCase().split(' ').filter(Boolean).join('-'),
            accessUrl: window.fixtureWebDavSettings.serviceUrl + (cleanRoot ? cleanRoot + '/' : ''),
            rootPath,
            displayPath: rootPath === '/' ? '/' : rootPath + '/',
            permission: body.permission || 'readwrite',
            status: 'active',
            generation: 1,
            passwordAvailable: true,
            createdAt: new Date().toISOString(),
            lastUsedAt: null,
            revokedAt: null,
          };
          window.fixtureWebDavCredentials.unshift(cred);
          window.fixtureWebDavSettings.activeCredentialCount = window.fixtureWebDavCredentials.filter((c) => c.status === 'active').length;
          return Response.json({ credential: cred, appPassword: 'abcd-efgh-ijkl-mnop-qrst-uvwx' }, { status: 201 });
        }
        if (url.pathname.endsWith('/revoke') && request.method === 'POST') {
          const id = url.pathname.split('/').slice(-2)[0];
          const target = window.fixtureWebDavCredentials.find((c) => c.id === id);
          if (!target) return Response.json({ error: 'not_found' }, { status: 404 });
          target.status = 'revoked';
          target.revokedAt = new Date().toISOString();
          window.fixtureWebDavSettings.activeCredentialCount = window.fixtureWebDavCredentials.filter((c) => c.status === 'active').length;
          return Response.json(target);
        }
        if (url.pathname === '/api/account/webdav/activity' && request.method === 'GET') {
          return Response.json({ items: window.fixtureWebDavActivities, nextCursor: null, hasMore: false });
        }
      }
      if (request.method === 'GET' && url.pathname === '/api/account/webdav/settings' && new URL(location.href).searchParams.has('hold-webdav')) {
        await new Promise(resolve => { window.releaseWebDavSettings = resolve; });
      }
      const { status, body } = fixtureFor(url.pathname);
      return Promise.resolve(Response.json(body, { status }));
    };
    if (isDesktop) {
      let maximized = false;
      if (${desktopAccountOnly}) {
        window.fixtureWindowsAlerts = [];
        window.fixtureWindowsClaims = [];
        window.fixtureWindowsOffers = 0;
        window.fixtureSessionRenewal = false;
        window.fixtureWindowFocused = true;
        document.hasFocus = () => window.fixtureWindowFocused;
      }
      const handlers = new Map();
      const clickHandlers = new Set();
      const subscriptions = new Map();
      let handlerId = 0;
      let subscriptionId = 0;
      window.fixtureNotificationListeners = () => [
        clickHandlers.size,
        [...subscriptions.values()].filter(event => event === 'desktop://notification-click').length,
      ];
      window.__TAURI_INTERNALS__ = { transformCallback(fn) {
        handlers.set(++handlerId,fn);
        return handlerId;
      }, unregisterCallback(id) {
        handlers.delete(id);
        clickHandlers.delete(id);
      }, invoke: async (command, args) => {
        if (${desktopStartup}) {
          if (command === 'desktop_bootstrap_state') {
            nativeReads.push(command);
            if (startup === 'slow') await new Promise(resolve => { window.releaseBoot = resolve; });
            return {activeServer:server, activeAccount:startup==='first' ? null : [server,email],
              servers:[], accounts:[], settings:fixtureSettings, updateStatus:{state:'idle'}};
          }
          if (command === 'desktop_restore_session') {
            nativeReads.push(command);
            if (startup === 'slow') await new Promise(resolve => { window.releaseRestore = resolve; });
            return startup !== 'missing';
          }
          if (command === 'desktop_connect_server') {
            nativeReads.push(command);
            if (startup === 'first') await new Promise(resolve => { window.releaseConnect = resolve; });
            return {compatible:startup!=='missing', serverOrigin:server, capabilities:{minDesktopVersion:'9.9.9'}};
          }
        }
        if(command === 'plugin:event|listen'){
          // Tauri allocates separate JS callbacks and Rust subscriptions.
          const subscription = ++subscriptionId;
          subscriptions.set(subscription,args.event);
          if(args.event === 'desktop://notification-click'){
            clickHandlers.add(args.handler);
            window.fixtureClickNotification = id => subscriptions.has(subscription) && handlers.get(args.handler)?.({payload:id});
          }
          return subscription;
        }
        if(command === 'plugin:event|unlisten') return subscriptions.delete(args.eventId);
        if (command === 'plugin:window|is_maximized') return maximized;
        if (command === 'plugin:window|toggle_maximize') {
          maximized = !maximized;
          window.dispatchEvent(new Event('resize'));
          return;
        }
        if (command === 'desktop_bootstrap_state') return { activeServer: server, activeAccount: [server, email] };
        if (command === 'desktop_restore_session') return true;
        if (${desktopAccountOnly} && command === 'desktop_notify_native') {
          window.fixtureWindowsAlerts.push(args.payload);
          if (args.payload.eventId === 'e'.repeat(32)) throw Error('Synthetic native failure');
          return true;
        }
        if (command === 'desktop_http_request') {
          if (args.serverUrl !== server) throw Error('Unexpected desktop target');
          const pathname = new URL(args.request.path, server).pathname;
          requests.push(pathname);
          if (${desktopStartup} && pathname === '/api/account/login') {
            const form = JSON.parse(args.request.body);
            if (form.email !== email || form.password !== 'fixture-password') throw Error('Missing login fields');
            return {status:200,body:JSON.stringify({email,isSuperAdmin:false}),headers:{'content-type':'application/json'}};
          }
          if (${desktopStartup} && pathname === '/api/account/session') {
            if (startup === 'slow') await new Promise(resolve => { window.releaseSession = resolve; });
            if (startup === 'expired' || window.expired || (startup === 'offline' && !window.reconnected)) {
              return {status:startup==='expired'||window.expired?401:503,body:JSON.stringify({error:'unavailable'}),headers:{'content-type':'application/json'}};
            }
          }
          if (${desktopAccountOnly} && pathname.startsWith('/api/account/notifications/')) {
            const payload = JSON.parse(args.request.body);
            const reply = body => ({ status:200,body:JSON.stringify(body),headers:{'content-type':'application/json'} });
            if (pathname.endsWith('/claim')) {
              window.fixtureWindowsClaims.push(payload);
              return reply({accepted:payload.accept && window.fixtureWindowsClaims.length !== 2});
            }
            if (payload.surface === 'windows' && !window.fixtureSessionRenewal) {
              window.fixtureSessionRenewal=true;
              return {...reply({error:'login_required'}),status:401};
            }
            if (payload.surface !== 'windows' || window.fixtureWindowsOffers >= 3) return new Promise(()=>{});
            const id = ++window.fixtureWindowsOffers === 3 ? 'e'.repeat(32) : 'f'.repeat(32);
            return reply({event:{
              id,receipt:crypto.randomUUID(),kind:'mail_new',workspaceScope:'local-preview',
              recipient:'local-preview:'+email,sourceAccountId:'a'.repeat(64),createdAt:new Date().toISOString(),
              title:'林悦',senderEmail:'sender@example.test',subtitle:'打样确认',description:'请确认样品。',
              previewRedacted:false,target:{type:'mail_thread',threadId:''},path:'/app/mail',
            }});
          }
          if (${desktopAccountOnly} && pathname === '/api/account/mail-preferences') {
            if (settingsUnavailable) return { status: 503, body: JSON.stringify({error:'database_unavailable'}), headers: {'content-type':'application/json'} };
            if (args.request.method === 'PATCH') {
              const patch = JSON.parse(args.request.body);
              preferenceWrites.push(patch);
              if (settingsWriteDenied) return {status:403,body:JSON.stringify({error:'forbidden'}),headers:{'content-type':'application/json'}};
              Object.assign(prefs, patch);
              sessionStorage.setItem('fixture-mail-preferences', JSON.stringify(prefs));
            }
          }
          if(pathname==='/api/account/integrations/vaultwarden'&&args.request.method==='PUT'&&window.fixtureVaultwardenSave){
            const submitted=JSON.parse(args.request.body);window.fixtureVaultwardenSavedBody=submitted;
            return {status:200,body:JSON.stringify({revision:'fixture-revision',origin:submitted.origin.endsWith('/')?submitted.origin.slice(0,-1):submitted.origin,enabled:submitted.enabled,verifiedVersion:'1.38.0',hasPassword:false}),headers:{'content-type':'application/json'}};
          }
          const { status, body } = fixtureFor(pathname);
          return { status, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
        }
        if (command === 'desktop_open_external_url') {window.fixtureVaultwardenExternal.push(args.url); return null;}
        nativeReads.push(command);
        if (command === 'desktop_get_settings') return { ...fixtureSettings };
        if (command === 'desktop_save_settings') {
          return new Promise((resolve, reject) => {
            window.releaseDesktopSave = (error) => {
              if (error) return reject(Error(error));
              Object.assign(fixtureSettings, args.settings);
              resolve({ ...fixtureSettings });
            };
          });
        }
        if (command === 'desktop_backup_database') {
          return new Promise((resolve, reject) => {
            window.releaseDesktopBackup = (error) => {
              if (error) reject(Error(error));
              else resolve('fixture-old-account-backup.db');
            };
          });
        }
        if (command === 'desktop_storage_stats') {
          return new Promise(resolve => {
            window.releaseStorageStats = (stats = {}) => resolve({
              installRoot: 'Fixture install', dataRoot: 'Fixture storage', databaseBytes: 1024,
              attachmentsBytes: 1024, savedAttachmentsBytes: 0, totalCacheBytes: 2048, ...stats,
            });
          });
        }
        if (command === 'desktop_sync_status') return { phase: 'completed', syncedThreads: 42 };
        if (command === 'desktop_set_sync_mode') {
          fixtureSettings.syncMode = args.mode;
          fixtureSettings.syncHistoryRange = args.historyRange;
          return { phase: 'completed', syncedThreads: 42 };
        }
        if (command === 'desktop_update_status') return { state: 'idle', currentVersion: '0.0.0-fixture' };
        if (command === 'desktop_about_info') return { version: '0.0.0-fixture', os: 'Windows fixture', arch: 'amd64', apiVersion: '1', schemaVersion: 1 };
        return null;
      } };
    }
    if (${accountOnly}) {
      window.fixtureEventSources = [];
      window.EventSource = class {
        constructor(url) { window.fixtureEventSources.push(String(url)); }
        addEventListener() {}
        close() {}
      };
    }
  }` });
  const heading = (title) => `[...document.querySelectorAll('h1,h2')].some(e => e.textContent.trim() === ${JSON.stringify(title)})`;
  const txt = (title) => `Boolean(document.body?.innerText.includes(${JSON.stringify(title)}))`;
  const nav = '[aria-label="设置分类"]';
  const click = (title) => evaluate(`[...document.querySelectorAll('${nav} button,${nav} a')].find(e => e.textContent.trim() === ${JSON.stringify(title)}).click()`);
  const navigate = (path) => navigateDocument(call, evaluate, origin + path);
  const reload = () => navigateDocument(call, evaluate);
  const openTool = async (label) => {
    const button = `document.querySelector('main button[aria-label="${label}"]')`;
    await until(`location.pathname === '/app/tools' && !!${button}`);
    await evaluate(`${button}.click()`);
  };
  const applicationRequests = () => evaluate('settingsRequests');
  const nativeReads = () => evaluate('settingsNativeReads');
  async function verifySettingsCentering(modeQuery) {
    await call('Emulation.setDeviceMetricsOverride', { width: 1680, height: 1000, deviceScaleFactor: 1, mobile: false });
    await navigate('/app/settings/account' + modeQuery);
    await until(heading('个人资料'));
    for (const order of ['app', 'preview']) {
      if (order === 'preview') {
        // The preview imports App (including dialog styles) before the global stylesheet.
        const globalStyle = `document.querySelector('style[data-vite-dev-id$="/styles/index.css"], link[rel="stylesheet"][href*="/index-"]')`;
        await evaluate(`document.head.append(${globalStyle})`);
        await until(`Boolean(${globalStyle}.sheet)`);
      }
      await assertCenteredContent(evaluate, '[data-content-width="settings"]');
      const gap = await evaluate(`parseFloat(getComputedStyle(document.querySelector('.intro')).marginBottom)`);
      assert.ok(gap > 0, order + ' settings heading must retain its spacing');
    }
    await call('Emulation.clearDeviceMetricsOverride');
  }
  async function verifyLabelEdits(dialog, manage) {
    const button = name => evaluate(`[...${dialog}.querySelectorAll('button')].find(b =>
      b.textContent.trim() === ${JSON.stringify(name)} || b.getAttribute('aria-label') === ${JSON.stringify(name)}).click()`);
    const writes = () => evaluate('fixtureLabelWrites');
    const names = () => evaluate('fixtureLabels.map(label => label.name)');
    const open = async () => {
      await evaluate('fixtureLabelWrites.length = 0; ' + manage + '.click()');
      await until(`${dialog} && getComputedStyle(${dialog}).opacity === '1'`);
    };
    const save = async () => {
      await button('保存');
      await until(`!${dialog}`);
    };
    const editName = async name => {
      const input = `${dialog}.querySelector('input[aria-label=标签名称]')`;
      await until(`!!${input}`);
      await evaluate(`(() => {
        const field = ${input};
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(name)});
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      })()`);
      await until(`!${input} && ${dialog}.textContent.includes(${JSON.stringify(name)})`);
    };
    const reconnect = async (name, index) => {
      await evaluate(`(() => {
        window.dispatchEvent(new Event('offline'));
        const now = Date.now;
        Date.now = () => now() + 600000;
        fixtureLabels.splice(${index}, 0, { ...fixtureLabels[0], id: crypto.randomUUID(),
          code: crypto.randomUUID(), name: ${JSON.stringify(name)} });
        fixtureLabels.forEach((label, i) => { label.sortOrder = (i + 1) * 10; });
        window.dispatchEvent(new Event('online'));
      })()`);
      await until(`document.body.textContent.includes(${JSON.stringify(name)})`);
      assert.equal(await evaluate(`${dialog}.textContent.includes(${JSON.stringify(name)})`), false,
        'reconnect refreshed the page while the original draft stayed open');
    };
    const ids = await evaluate('fixtureLabels.map(label => label.id)');
    assert.equal(ids.length, 6);
    await reconnect('新标签甲', 6);
    await save();
    assert.deepEqual(await writes(), [], 'saving an untouched stale draft must issue no writes');
    assert.equal((await names()).at(-1), '新标签甲');

    await open();
    await button('重命名标签 2');
    await editName('改名');
    await evaluate("fixtureLabels[1].colorToken = 'rose'; fixtureLabels.splice(5, 1)");
    await reconnect('新标签乙', 6);
    await save();
    assert.deepEqual(await writes(), [{ method: 'PATCH', id: ids[1],
      body: { name: '改名', colorToken: null, sortOrder: null } }], 'only the edited field is patched');
    assert.equal(await evaluate('fixtureLabels[1].colorToken'), 'rose');
    assert.deepEqual(await names(), ['标签 1', '改名', '标签 3', '标签 4', '标签 5', '新标签甲', '新标签乙']);

    await open();
    await button('删除标签 3');
    await reconnect('新标签丙', 1);
    const [first, second] = await evaluate(`[...${dialog}.querySelectorAll('[data-slot=sortable-item-handle]')].slice(0, 2).map(handle => {
      const { x, y, width, height } = handle.getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2 };
    })`);
    const mouse = (type, point, buttons) => call('Input.dispatchMouseEvent',
      { type, ...point, button: 'left', buttons, clickCount: 1 });
    await mouse('mousePressed', first, 1);
    await mouse('mouseMoved', { ...first, y: first.y + 14 }, 1);
    await until(`!!${dialog}.querySelector('[data-dragging=true]')`);
    await mouse('mouseMoved', second, 1);
    await until(`${dialog}.querySelector('[id^=DndLiveRegion]')?.textContent.includes('${ids[1]}')`);
    await mouse('mouseReleased', second, 0);
    await until(`${dialog}.querySelector('[data-slot=sortable-item]').textContent.includes('改名')`);
    // dnd-kit suppresses document clicks for 50ms after mouseup, including synthetic clicks.
    await wait(60);
    await save();
    assert.deepEqual((await writes()).map(({ method, id }) => [method, id]),
      [['DELETE', ids[2]], ['POST', 'reorder']]);
    assert.deepEqual(await names(), ['改名', '新标签丙', '标签 1', '标签 4', '标签 5', '新标签甲', '新标签乙']);
    assert.deepEqual((await writes())[1].body.ids, await evaluate('fixtureLabels.map(label => label.id)'));

    await open();
    await button('重命名改名');
    await editName('本地改名');
    await button('删除标签 4');
    await evaluate("fixtureLabels[0].name = '远端改名'");
    await button('保存');
    await until(`${dialog}?.querySelector('[role=alert]')?.textContent.includes('重新打开')`);
    assert.deepEqual(await writes(), [], 'same-field conflict must be checked before any deletion');
    await button('取消');
    await until(`!${dialog}`);

    await open();
    await button('删除新标签乙');
    await button('重命名标签 1');
    await editName('本地覆盖');
    await evaluate(`window.fixtureAfterLabelDelete = () => {
      fixtureLabels.find(label => label.name === '标签 1').name = '删除期间的更名';
      window.fixtureAfterLabelDelete = null;
    }`);
    await button('保存');
    await until(`!${dialog} || ${dialog}.querySelector('[role=alert]')?.textContent.includes('重新打开')`);
    assert.deepEqual((await writes()).map(write => write.method), ['DELETE'],
      'the post-delete refetch exposed a conflict before the next queued PATCH');
    assert.ok((await names()).includes('删除期间的更名'));
    await button('取消');
    await until(`!${dialog}`);

    await open();
    await button('删除标签 4');
    await button('切换标签 5颜色（当前：湛蓝）');
    await evaluate("fixtureLabels.find(item => item.name === '标签 5').name = '远端保留'");
    for (const name of ['新增甲', '新增乙']) {
      await button('添加标签');
      await editName(name);
    }
    await evaluate("window.fixtureFailLabel = '新增乙'");
    await button('保存');
    await until(`${dialog}?.querySelector('[role=alert]')?.textContent.includes('重复')`);
    await save();
    const attempts = await writes();
    assert.deepEqual(attempts.slice(0, 2), [
      { method: 'DELETE', id: ids[3], body: {} },
      { method: 'PATCH', id: ids[4], body: { name: null, colorToken: 'indigo', sortOrder: null } },
    ]);
    assert.deepEqual(attempts.slice(2).map(({ method, body }) => [method, body.name]),
      [['POST', '新增甲'], ['POST', '新增乙'], ['POST', '新增乙']], 'retry only the outstanding creation');
    assert.ok((await names()).includes('远端保留'));
    assert.deepEqual((await names()).slice(-2), ['新增甲', '新增乙']);
    console.info('WORKSPACE_LABEL_STALE_EDIT_AND_RETRY_PASS');
  }
  async function verifyLabelDialog() {
    assert.ok(webAccountOnly, 'Label dialog requires authenticated web fixtures');
    const dialog = "document.querySelector('[data-slot=dialog-content]')";
    const manage = "[...document.querySelectorAll('button')].find(b => b.textContent.trim()==='管理')";
    const measure = () => evaluate(`(()=>{const d=${dialog},body=d.querySelector('.business-dialog'),footer=d.querySelector('[data-slot=dialog-footer]'),head=d.querySelector('[data-slot=dialog-header]');const bounds=x=>{const r=x.getBoundingClientRect();return {top:r.top,bottom:r.bottom,left:r.left,right:r.right}};return {viewport:innerHeight,dialog:bounds(d),header:bounds(head),footer:bounds(footer),fixedFooter:footer.parentElement===d,bodyHeight:body.clientHeight,bodyScroll:body.scrollHeight,bodyWidth:body.clientWidth,bodyScrollWidth:body.scrollWidth,outerHeight:d.clientHeight,outerScroll:d.scrollHeight};})()`);
    async function openLabels(count,width,height,dark=false) {
      await call('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
      await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:dark?'dark':'light'}]});
      await navigate('/app/settings/labels?fixture=1&label-count='+count+'&label-theme='+(dark?'dark':'light'));
      await until("document.documentElement.classList.contains('"+(dark?'dark':'light')+"')");
      await until(`${manage} && !${manage}.disabled`);
      await evaluate(manage+'.click()');
      await until(`!!${dialog}?.querySelector('[data-slot=dialog-footer]')`);
      await until(`getComputedStyle(${dialog}).opacity==='1'`);
      return measure();
    }
    const compact = await openLabels(6,1280,720);
    await verifyLabelEdits(dialog, manage);
    const shorter = await openLabels(6,1280,560);
    const overflow = await openLabels(24,390,560,true);
    console.info('Workspace label dialog geometry:', JSON.stringify({compact,shorter,overflow}));
    for (const layout of [compact,shorter,overflow]) {
      assert.ok(layout.fixedFooter, 'footer is outside the scrolling body');
      assert.ok(layout.header.top>=layout.dialog.top-1 && layout.footer.bottom<=layout.dialog.bottom+1, 'header/footer remain visible');
      assert.ok(layout.bodyScrollWidth<=layout.bodyWidth+1, 'body must not scroll horizontally');
      assert.ok(layout.outerScroll<=layout.outerHeight+1, 'only the inner body may scroll');
      assert.ok(layout.dialog.top>=0 && layout.dialog.bottom<=layout.viewport+1, 'dialog fits the viewport');
    }
    for (const layout of [compact,shorter]) assert.ok(layout.bodyScroll<=layout.bodyHeight+1,'six labels naturally fit without scrolling');
    assert.ok(overflow.bodyScroll>overflow.bodyHeight+1,'overflowing labels remain scrollable');
    await evaluate(`${dialog}.querySelector('.business-dialog').scrollTop=100000`);
    const scrolled = await measure();
    assert.deepEqual(scrolled.footer,overflow.footer,'scrolling keeps footer stationary');
    await evaluate(`[...${dialog}.querySelectorAll('button')].find(b=>b.textContent.trim()==='取消').click()`);
    await until(`!${dialog}`);
    await navigate('/app/settings/crm?fixture=1');
    await until(txt('测试来源'));
    await evaluate("document.querySelector('button[aria-label=管理客户来源]').click()");
    await until(`!!${dialog}?.querySelector('[data-slot=dialog-footer]')`);
    const crm = await measure();
    assert.ok(crm.fixedFooter && crm.bodyScrollWidth<=crm.bodyWidth+1, 'CRM classification shares the fixed footer pattern');
    await evaluate(`[...${dialog}.querySelectorAll('button')].find(b=>b.textContent.trim()==='取消').click()`);
    await until(`!${dialog}`);
    console.info('WORKSPACE_LABEL_DIALOG_COMPACT_OVERFLOW_PASS');
  }
  if (desktopStartup) {
    const loader = 'document.querySelector(\'main[data-slot="page-loading"]\')';
    const workspace = 'document.querySelector(\'[data-slot="sidebar-wrapper"]\')';
    const login = 'document.querySelector(\'[data-slot="sign-in"] input[type="password"]\')';
    const capture = async name => {
      const dir = process.env.GETRICH_STARTUP_CAPTURES;
      if (!dir) return;
      const {data} = await call('Page.captureScreenshot', {format:'png'});
      await writeFile(join(dir,name+'.png'),Buffer.from(data,'base64'));
    };
    const count = async command => (await nativeReads()).filter(value => value === command).length;
    const trace = async () => evaluate('window.startupTrace');
    const paused = [];
    socket.addEventListener('message', ({data}) => {
      const msg = JSON.parse(data);
      if (msg.method === 'Fetch.requestPaused') paused.push(msg.params.requestId);
    });
    const screens = [[1100,'light','/'],[640,'dark','/sign-in'],[390,'light','/app/settings/mail']];
    if (process.env.GETRICH_STARTUP_CAPTURES) {
      screens.push(...screens.map(([width,theme,path])=>[width,theme==='light'?'dark':'light',path]));
    }
    for (const [width,theme,path] of screens) {
      await call('Emulation.setDeviceMetricsOverride', {width,height:720,deviceScaleFactor:1,mobile:false});
      await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:width===390?'reduce':'no-preference'}]});
      const holdShell = width === 1100 && theme === 'light';
      if (holdShell) await call('Fetch.enable',{patterns:[{urlPattern:origin+'/assets/App-*.js'}]});
      await navigate(path+'?desktop&startup=slow&label-theme='+theme);
      await until('typeof window.releaseBoot==="function"');
      await until(`!!${loader}?.querySelector('img')?.naturalWidth`);
      await capture('startup-'+width+'-'+theme);
      console.info('bootstrap',width,await trace(),await count('desktop_bootstrap_state'));
      assert.equal(await evaluate(`!!${loader}?.querySelector('img') && !document.querySelector('[data-slot=sign-in]')`),true);
      assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight'),true);
      if(width===390) assert.equal(await evaluate(`getComputedStyle(${loader}.querySelector('[data-slot=spinner] span')).animationName`),'none');
      await evaluate(`window.initialLoader=${loader}; window.releaseBoot()`);
      await until('typeof window.releaseRestore==="function"');
      assert.deepEqual(await applicationRequests(),[]);
      await evaluate('window.releaseRestore()');
      await until('typeof window.releaseSession==="function"');
      assert.deepEqual(await applicationRequests(),['/api/account/session']);
      assert.equal(await evaluate(`window.initialLoader===${loader} && !${workspace}`),true);
      if (holdShell) assert.ok(paused.length, 'shell must load concurrently with verification');
      await evaluate('window.releaseSession()');
      await until(`location.pathname==='${path.startsWith('/app/') ? path : '/app/tasks'}'`);
      if (holdShell) {
        assert.equal(await evaluate(`window.initialLoader===${loader} && !${workspace}`),true);
        await call('Fetch.disable');
      }
      await until(`!!${workspace} && !document.querySelector('[data-slot=page-loading]')`);
      if (path.startsWith('/app/')) await until(heading('发送设置'));
      assert.deepEqual((await trace()).map(x=>x.view),['loading','workspace']);
      assert.equal(await count('desktop_bootstrap_state'),1);
      assert.equal(await count('desktop_restore_session'),1);
      assert.equal(await count('desktop_connect_server'),0);
      console.info('desktop',width,await trace());
    }
    for (const mode of ['first','missing','expired']) {
      await navigate('/?desktop&startup='+mode);
      await until(`!!${login}`);
      if(mode==='missing') await until(txt('客户端版本过低'));
      assert.equal(await count('desktop_bootstrap_state'),1);
      assert.equal(await count('desktop_connect_server'),1);
      assert.equal(await count('desktop_restore_session'),mode==='first'?0:1);
      assert.deepEqual(await applicationRequests(),mode==='expired'?['/api/account/session']:[]);
      assert.equal((await trace()).some(x=>x.view==='workspace'),false);
      if (mode === 'first' || mode === 'missing') {
        if (mode === 'first') await until('typeof window.releaseConnect==="function"');
        await evaluate(`(() => {
          const form = document.querySelector('[data-slot="sign-in"] form');
          form.elements.email.value = 'settings-sections@example.test';
          form.elements.password.value = 'fixture-password';
          form.requestSubmit();
          form.requestSubmit();
        })()`);
        if (mode === 'missing') {
          await until(`${login}?.value==='' && !${login}?.disabled && ${txt('客户端版本过低')}`);
          assert.deepEqual(await applicationRequests(),[], 'incompatible clients must not submit credentials');
          continue;
        }
        assert.equal(await count('desktop_connect_server'),1,'submit must join the initial capability check');
        assert.deepEqual(await applicationRequests(),[]);
        await evaluate('window.releaseConnect()');
        await until(`!!${workspace} && location.pathname==='/app/tasks'`);
        assert.equal((await applicationRequests()).filter(path=>path==='/api/account/login').length,1);
        assert.equal(await count('desktop_sign_in_complete'),1);
      }
    }
    await navigate('/?desktop&startup=offline');
    await until(`!!${workspace} && location.pathname==='/app/tasks'`);
    await evaluate("window.reconnected=true; window.dispatchEvent(new Event('online'))");
    await until("settingsRequests.filter(p=>p==='/api/account/session').length>=2");
    assert.equal((await trace()).some(x=>x.view==='login'),false);
    await until("settingsNativeReads.includes('desktop_trigger_mail_sync')");
    await evaluate("window.expired=true; window.dispatchEvent(new Event('focus'))");
    await until(`!!${login} && !${workspace}`);
    assert.equal(await count('desktop_sign_out'),1);
    console.info('DESKTOP_STARTUP_PASS');
  } else if (desktopStorageOnly) {
    const input = "document.querySelector('#attachment-cache-limit')";
    const save = input + "?.closest('form').querySelector('button[type=submit]')";
    const change = (value) => evaluate(`(() => {
      const input = ${input};
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const stats = async (cachedMiB) => {
      await until('typeof window.releaseStorageStats === "function"');
      await evaluate(`releaseStorageStats({ attachmentsBytes: ${cachedMiB} * 1048576,
        savedAttachmentsBytes: 2048 * 1048576, databaseBytes: 256 * 1048576,
        totalCacheBytes: (${cachedMiB} + 256) * 1048576 }); window.releaseStorageStats = null;`);
    };
    await navigate('/app/settings/desktop-storage?desktop=1');
    await until(`${input}?.value === '1024' && ${save}?.disabled`);
    await stats(1536);
    await until(txt('超出上限 2.50 GiB'));
    assert.ok(await evaluate(txt('合计 3.50 GiB · 缓存 1.50 GiB · 长期保存 2.00 GiB')));
    assert.ok(await evaluate(txt('数据缓存 1.75 GiB')));
    for (const value of ['', '0', '-1', '1.5', '1e3', '4294967296']) {
      await change(value);
      await until(`${input}.getAttribute('aria-invalid') === 'true' && ${save}.disabled`);
    }
    assert.equal((await nativeReads()).includes('desktop_save_settings'), false);
    for (const value of ['1', '4294967295', '512']) {
      await change(value);
      await until(`!${save}.disabled`);
    }
    await evaluate(`fixtureDesktopSettings.launchAtStartup = true; ${save}.click()`);
    await until(`typeof window.releaseDesktopSave === 'function' && ${input}.disabled && ${save}.disabled`);
    await evaluate("releaseDesktopSave('fixture-quota-error'); window.releaseDesktopSave = null");
    await until(`${input}.value === '512' && !${save}.disabled`);
    assert.equal(await evaluate('fixtureDesktopSettings.attachmentCacheLimitMb'), 1024);
    await evaluate(`${save}.click()`);
    await until('typeof window.releaseDesktopSave === "function"');
    await evaluate('releaseDesktopSave(); window.releaseDesktopSave = null;');
    await stats(0);
    await until(`${input}.value === '512' && !${input}.disabled && ${save}.disabled`);
    assert.equal(await evaluate('fixtureDesktopSettings.attachmentCacheLimitMb'), 512);
    assert.equal(await evaluate('fixtureDesktopSettings.launchAtStartup'), true);
    assert.ok(await evaluate(txt('合计 2.00 GiB · 缓存 0 B · 长期保存 2.00 GiB')));
    assert.ok(await evaluate(txt('超出上限 1.50 GiB')));
    assert.ok(await evaluate(txt('长期保存的文件已占满额度')));
    await call('Emulation.setDeviceMetricsOverride', { width: 520, height: 680, deviceScaleFactor: 1, mobile: false });
    await until(`${input}?.offsetWidth > 0 && innerWidth === 520`);
    assert.ok(await evaluate(`(() => {
      const section = document.querySelector('section[aria-labelledby=desktop-storage]');
      return section.scrollWidth <= section.clientWidth + 1 && ${save}.getBoundingClientRect().right <= innerWidth;
    })()`), 'the attachment limit and save control fit narrow windows');
    await change('2048');
    await evaluate(`${save}.click()`);
    await until('typeof window.releaseDesktopSave === "function"');
    await evaluate('releaseDesktopSave()');
    await stats(0);
    await until(`${input}.value === '2048' && !${input}.disabled && ${save}.disabled`);
    assert.equal(await evaluate(txt('超出上限')), false);
    console.info('Desktop attachment quota, retained originals, error recovery and narrow layout passed');
  } else if (desktopSyncOnly) {
    const syncMode = "document.querySelector('[role=combobox][aria-label=同步模式]')";
    const syncHistory = "document.querySelector('[role=combobox][aria-label=历史同步范围]')";
    await navigate('/app/settings/desktop-sync?desktop=1');
    await until(`${syncMode} && !${syncMode}.disabled && ${syncHistory} && !${syncHistory}.disabled`);
    assert.match(await evaluate(`${syncMode}.textContent`), /智能同步/);
    assert.match(await evaluate(`${syncHistory}.textContent`), /最近 90 天/);
    await evaluate(`${syncMode}.focus()`);
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    const fullOffline = "[...document.querySelectorAll('[role=option]')].find(e => e.textContent.trim() === '完整离线同步')";
    await until(`Boolean(${fullOffline})`);
    await evaluate(`${fullOffline}.click()`);
    await until(`${syncMode}?.textContent.includes('完整离线同步') && !${syncHistory}.disabled`);
    await evaluate(`${syncHistory}.click()`);
    const allHistory = "[...document.querySelectorAll('[role=option]')].find(e => e.textContent.trim() === '全部历史')";
    await until(`Boolean(${allHistory})`);
    await evaluate(`${allHistory}.click()`);
    await until(`${syncHistory}?.textContent.includes('全部历史') && !${syncMode}.disabled`);
    assert.match(await evaluate(`${syncMode}.textContent`), /完整离线同步/);
    assert.equal((await nativeReads()).filter(x => x === 'desktop_set_sync_mode').length, 2);
    console.info('Desktop sync selects passed keyboard opening and both settings writes');
  } else if (assistantIsolation) {
    await navigate('/app/home?fixture=1');
    await until("[...document.querySelectorAll('button')].some(e=>e.getAttribute('aria-label')==='招财 AI')");
    await evaluate("[...document.querySelectorAll('button')].find(e=>e.getAttribute('aria-label')==='招财 AI').click()");
    await until("!!document.querySelector('textarea[aria-label=\"询问招财 AI\"]')");
    await wait(500);
    const input="document.querySelector('textarea[aria-label=\"询问招财 AI\"]')";
    const commits=()=>evaluate('({...window.fixtureReactCommits})');
    const before=await commits();
    for(let i=1;i<=8;i++){
      await evaluate(`(()=>{const el=${input};Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el,'fixture question '.slice(0,${i}));el.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      await wait(70);
    }
    const after=await commits();
    assert.ok((after.AssistantModelProvider??0)>(before.AssistantModelProvider??0),'assistant model commits must be observed');
    assert.equal(after.AuthenticatedWorkspace,before.AuthenticatedWorkspace,'assistant prompt updates must not rerender workspace');
    console.info('ASSISTANT_PROMPT_COMMIT_ISOLATION_PASS', before.AuthenticatedWorkspace,after.AuthenticatedWorkspace,before.AssistantModelProvider,after.AssistantModelProvider);
    await evaluate(`(()=>{const el=${input};Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el,'');el.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await evaluate("document.querySelector('button[aria-label=模拟语音输入]').click()");
    await wait(400);
    const heard=await evaluate(`${input}.value`);
    assert.ok(heard.length>=2,'simulated dictation must survive model updates');
    await until("!!document.querySelector('button[aria-label=模拟语音输入]')");
    await evaluate("document.querySelector('button[aria-label=提交问题]').click()");
    await until("!!document.querySelector('[data-turn-status=complete]')");
    const streamed=await commits();
    assert.equal(streamed.AuthenticatedWorkspace,before.AuthenticatedWorkspace,'assistant stream must not rerender workspace');
    console.info('ASSISTANT_DEMO_STREAM_COMMIT_ISOLATION_PASS',before.AuthenticatedWorkspace,streamed.AuthenticatedWorkspace,streamed.AssistantModelProvider);
    await evaluate("document.querySelector('button[aria-label=模拟语音输入]').click()");
    await wait(250);await evaluate("document.querySelector('button[aria-label=任务]').click()");
    await until("location.pathname==='/app/tasks'");
    await wait(250);assert.equal(await evaluate("!!document.querySelector('button[aria-label=停止模拟语音输入]')"),false);
    console.info('ASSISTANT_ROUTE_DICTATION_CLEANUP_PASS');
  } else if (pageLoadingOnly) {
    await navigate('/app/settings/account?fixture=1');
    await until(heading('个人资料'));
    const paused = [];
    socket.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.method === 'Fetch.requestPaused') paused.push(msg.params.requestId);
    });
    await call('Fetch.enable', { patterns: [
      { urlPattern: origin + '/src/pages/tasks/TasksPage.tsx*' },
      { urlPattern: origin + '/assets/TasksPage-*.js' },
    ] });
    await call('Emulation.setDeviceMetricsOverride', {width:1280,height:720,deviceScaleFactor:1,mobile:false});
    await evaluate("document.querySelector('button[aria-label=任务]').click()");
    const loading = "document.querySelector('[aria-label=正在加载页面]')";
    await until(`!!${loading}?.querySelector('[data-slot=spinner]')`);
    const measure = () => evaluate(`(() => {
      const spinner = ${loading}.querySelector('[data-slot=spinner]');
      const r = spinner.getBoundingClientRect(), pane = document.querySelector('[data-workspace-content]').getBoundingClientRect();
      const dots = [...spinner.children].map(e => ({width:e.getBoundingClientRect().width, color:getComputedStyle(e).backgroundColor, animation:getComputedStyle(e).animationName, delay:getComputedStyle(e).animationDelay}));
      return {dx:Math.abs(r.x+r.width/2-pane.x-pane.width/2),dy:Math.abs(r.y+r.height/2-pane.y-pane.height/2),dots,text:${loading}.innerText.trim(),color:getComputedStyle(spinner).color};
    })()`);
    const desktop = await measure();
    console.info('PAGE_LOADING_DESKTOP', JSON.stringify(desktop));
    assert.ok(desktop.dx <= 1 && desktop.dy <= 1, 'page loader must center in content area');
    assert.equal(desktop.dots.length, 3);
    assert.equal(desktop.text, '');
    assert.ok(desktop.dots.every(d => d.width === 8 && d.color === desktop.color && d.animation !== 'none'));
    assert.deepEqual(desktop.dots.map(d=>d.delay),['-0.3s','-0.15s','0s']);
    // The same indicator follows the installed dark theme and reduced-motion preference.
    await evaluate("document.documentElement.classList.add('dark')");
    await call('Emulation.setDeviceMetricsOverride', {width:390,height:560,deviceScaleFactor:1,mobile:true});
    await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
    const mobile = await measure();
    console.info('PAGE_LOADING_MOBILE', JSON.stringify(mobile));
    assert.ok(mobile.dx <= 1 && mobile.dy <= 1);
    assert.ok(mobile.dots.every(d=>d.animation==='none' && d.color===mobile.color), 'reduced motion remains static');
    assert.notEqual(mobile.color,desktop.color,'dark theme uses its own muted foreground');
    assert.ok(paused.length > 0, 'must exercise real pending chunk');
    for (const requestId of paused) await call('Fetch.continueRequest',{requestId});
    await call('Fetch.disable');
    await until("location.pathname==='/app/tasks' && !document.querySelector('[aria-label=正在加载页面]')");
    // Home does not use the split-page layout. It still fills the same content pane.
    paused.length=0;
    await call('Emulation.setDeviceMetricsOverride',{width:1280,height:720,deviceScaleFactor:1,mobile:false});
    await call('Fetch.enable',{patterns:[
      {urlPattern:origin+'/src/pages/dashboard/HomePage.tsx*'},
      {urlPattern:origin+'/assets/HomePage-*.js'},
    ]});
    await until("!!document.querySelector('button[aria-label=运营总览]')");
    await evaluate("document.querySelector('button[aria-label=运营总览]').click()");
    await until(`!!${loading}?.querySelector('[data-slot=spinner]')`);
    const home=await measure();
    console.info('PAGE_LOADING_HOME',JSON.stringify(home));
    assert.ok(home.dx<=1&&home.dy<=1&&paused.length>0);
    for(const requestId of paused) await call('Fetch.continueRequest',{requestId});
    await call('Fetch.disable');
    await until("location.pathname==='/app/home' && !document.querySelector('[aria-label=正在加载页面]')");
    console.info('PAGE_LOADING_CENTER_PASS');
  } else if (routeRecovery) {
    await call('Network.setBlockedURLs',{urls:[origin+'/api/*','https://*/*',origin+'/src/pages/tasks/TasksPage.tsx*']});
    await navigate('/app/home?fixture=1');await until("!!document.querySelector('button[aria-label=邮件中心]')");
    await evaluate("window.fixtureRouteMarker='same document';document.querySelector('button[aria-label=任务]').click()");
    await until("!!document.querySelector('[data-workspace-route-error=chunk]')");
    assert.ok(await evaluate("!!document.querySelector('button[aria-label=邮件中心]')"));assert.equal(await evaluate("window.fixtureRouteMarker"),'same document');
    await wait(1500);assert.equal(await evaluate("window.fixtureRouteMarker"),'same document');
    console.info('BLOCKED_ROUTE_CHUNK_SHELL_RETAINS_NO_AUTORELOAD_PASS');
    await evaluate("document.querySelector('button[aria-label=设置]').click()");await until("!!document.querySelector('[aria-label=设置分类]')");
    await call('Network.setBlockedURLs',{urls:[origin+'/api/*','https://*/*',origin+'/src/pages/settings/sections/NotificationSettings.tsx*']});
    await click('通知');await until("!!document.querySelector('[data-workspace-route-error=chunk]')");
    assert.ok(await evaluate("!!document.querySelector('[aria-label=设置分类]')"));assert.equal(await evaluate("window.fixtureRouteMarker"),'same document');
    await click('账号');await until(heading('个人资料'));assert.equal(await evaluate("!!document.querySelector('[data-workspace-route-error]')"),false);
    await click('通知');await until("!!document.querySelector('[data-workspace-route-error=chunk]')");
    await call('Network.setBlockedURLs',{urls:[origin+'/api/*','https://*/*']});
    await evaluate("[...document.querySelectorAll('[data-workspace-route-error] button')].find(b=>b.innerText.trim()==='刷新页面').click()");
    await until("!!document.querySelector('[aria-label=新邮件通知]')");
    assert.equal(await evaluate("!!window.fixtureRouteMarker"),false);
    console.info('SETTINGS_CHUNK_ERROR_CONTAINED_EXPLICIT_RELOAD_RECOVERY_PASS');
  } else if (shellRecovery) {
    await call('Network.setBlockedURLs',{urls:[origin+'/api/*','https://*/*',origin+'/src/app/App.tsx*']});
    await navigate('/app/home?fixture=1');await until("!!document.querySelector('[data-workspace-route-error=chunk]')");
    assert.ok(await evaluate("document.body.innerText.includes('未能加载工作台')"));
    await call('Network.setBlockedURLs',{urls:[origin+'/api/*','https://*/*']});
    await evaluate("[...document.querySelectorAll('[data-workspace-route-error] button')].find(b=>b.innerText.trim()==='刷新页面').click()");
    await until("!!document.querySelector('button[aria-label=邮件中心]')");
    console.info('AUTHENTICATED_SHELL_CHUNK_RECOVERY_PASS');
  } else if (signinAssets) {
    assert.ok(startupOnly);await navigate('/sign-in');await until("typeof window.releaseFixtureSession==='function'");
    const resources=await evaluate("performance.getEntriesByType('resource').map(r=>r.name)");
    assert.ok(!resources.some(r=>r.includes('/src/services/integrations/mail.ts')||r.includes('/src/services/integrations/connection-state.ts')||r.includes('/src/app/App.tsx')));
    await evaluate("window.releaseFixtureSession(401)");
    console.info('UNAUTHENTICATED_SIGNIN_EXCLUDES_INTEGRATION_RUNTIME_PASS');
  } else if (labelsDialogOnly) {
    await verifyLabelDialog();
  } else if (vaultwardenDialogOnly) {
    assert.ok(accountOnly, 'Vaultwarden dialog requires authenticated account fixture');
    const modeQuery = desktopAccountOnly ? '&desktop=1' : '&fixture=1';
    const dialog = `document.querySelector('[data-slot="dialog-content"]')`;
    await call('Emulation.setDeviceMetricsOverride',{width:436,height:563,deviceScaleFactor:1,mobile:true});
    await navigate('/app/settings/connections?category=tools'+ modeQuery);
    await until(`!!document.querySelector('[role="article"][aria-label="Vaultwarden"] button')`);
    await evaluate(`[...document.querySelectorAll('[role="article"][aria-label="Vaultwarden"] button')].find(e=>e.innerText.trim()==='连接').click()`);
    await until(`${dialog}?.querySelector('input')?.value.startsWith('https://')`);
    await evaluate("window.fixtureVaultwardenProbeError='forbidden_outbound_target'");
    await evaluate(`[...${dialog}.querySelectorAll('button')].find(e=>e.innerText.trim()==='测试连接').click()`);
    await until(`${dialog}?.querySelector('[role="alert"]')?.innerText.includes('Fake-IP')`);
    assert.equal(await evaluate(`${dialog}.querySelector('[role="alert"]').innerText.includes('地址格式')`),false,'a restricted resolved IP is not a malformed URL');
    await evaluate("window.fixtureVaultwardenProbeError=null");
    await evaluate(`[...${dialog}.querySelectorAll('button')].find(e=>e.innerText.trim()==='测试连接').click()`);
    await until(`${dialog}?.innerText.includes('1.38.0')`);
    await evaluate(`${dialog}.querySelector('[role="switch"]').click()`);
    assert.equal(await evaluate(`!![...${dialog}.querySelectorAll('button')].find(b=>b.innerText.trim()==='验证并启用'&&!b.disabled)`),true,'service enables only verified configuration');
    assert.equal(await evaluate(`!!${dialog}.querySelector('input[type=password]')`),false,'GetRich must never collect the vault master password');
    const measure = () => evaluate(`(()=>{const d=${dialog};const body=d.querySelector('.business-dialog');const rect=d.getBoundingClientRect();return {viewport:innerWidth,dialogWidth:d.clientWidth,dialogScroll:d.scrollWidth,bodyWidth:body.clientWidth,bodyScroll:body.scrollWidth,buttons:[...d.querySelectorAll('button')].filter(b=>b.offsetWidth).map(b=>({label:b.innerText, left:b.getBoundingClientRect().left, right:b.getBoundingClientRect().right})), overflow:[...d.querySelectorAll('*')].filter(e=>e.clientWidth>0&&e.scrollWidth>e.clientWidth+2&&e.tagName!=='INPUT').map(e=>({tag:e.tagName,className:String(e.className).slice(0,120),width:e.clientWidth,scroll:e.scrollWidth})),rect:{left:rect.left,right:rect.right},status:[...d.querySelectorAll('[role=status]')].map(e=>e.innerText).join(' ')};})()`);
    const desktop = await measure();
    await call('Emulation.setDeviceMetricsOverride',{width:320,height:563,deviceScaleFactor:1,mobile:true});
    await wait(250);
    const narrow = await measure();
    console.info('Vaultwarden dialog geometry:', JSON.stringify({desktop,narrow}));
    for (const layout of [desktop,narrow]) {
      assert.ok(layout.dialogScroll<=layout.dialogWidth+1, 'dialog must not scroll horizontally');
      assert.ok(layout.bodyScroll<=layout.bodyWidth+1, 'body must not scroll horizontally');
      assert.ok(layout.buttons.every(b=>b.left>=layout.rect.left-1&&b.right<=layout.rect.right+1), 'all buttons stay inside dialog');
      assert.equal(layout.status,'连接成功 · 1.38.0');
    }
    assert.deepEqual((await applicationRequests()).filter(p=>p.includes('vaultwarden')), ['/api/account/integrations/vaultwarden','/api/account/integrations/vaultwarden/test','/api/account/integrations/vaultwarden/test']);
    // Saving enables the service only. Login belongs to the independent
    // browser frame; no official-site redirect or master password submission.
    await evaluate("window.fixtureVaultwardenSave=true");
    await evaluate(`[...${dialog}.querySelectorAll('button')].find(b=>b.innerText.trim()==='验证并启用').click()`);
    await until("!!window.fixtureVaultwardenSavedBody");
    const savedBody=await evaluate("window.fixtureVaultwardenSavedBody");
    assert.deepEqual(Object.keys(savedBody).sort(),['enabled','origin','revision']);
    assert.equal(savedBody.enabled,true);
    await until(`!${dialog}`);
    assert.equal(await evaluate("location.pathname"),'/app/settings/connections');
  } else if (shippingToolsOnly) {
    assert.ok(webAccountOnly, 'Shipping tools require authenticated web fixtures');
    const rail = "document.querySelector('button[aria-label=工具]')";
    const ratesLoaded = "performance.getEntriesByType('resource').some(r=>r.name.includes('/ShippingRatePage-') || new URL(r.name).pathname.endsWith('/ShippingRatePage.tsx'))";
    // Shipping can report disabled before the independent WebDAV query enables Tools.
    await navigate('/app/tools/shipping-rates?fixture=1&webdav-enabled&hold-webdav');
    await until(txt('运费查询尚未启用。'));
    await until("typeof window.releaseWebDavSettings === 'function'");
    assert.equal(await evaluate(`!!${rail}`), false);
    await evaluate('window.releaseWebDavSettings()');
    await until(txt('返回工具'));
    assert.equal(await evaluate(ratesLoaded), false);
    assert.equal(await evaluate(`${rail}?.getAttribute('aria-current')`), 'page');
    await navigate('/app/tools/shipping-rates?fixture=1&carrier=all&shipping-enabled');
    await until(txt('查询条件'));
    assert.equal(await evaluate('location.pathname'), '/app/tools/shipping-rates');
    await assertCenteredContent(evaluate, 'main [data-content-width="page"]');
    assert.equal(await evaluate("performance.getEntriesByType('resource').some(r=>r.name.includes('/ToolsPage-') || r.name.includes('/WebDavPage-'))"), false);
    await navigate('/app/tools?fixture=1&carrier=all&shipping-enabled&tool=shipping-rates');
    await until(txt('比较多家物流运费与时效'));
    await assertCenteredContent(evaluate, 'main [data-content-width="page"]');
    assert.ok(await evaluate(`(() => {
      const title = document.querySelector('main h1').getBoundingClientRect();
      const cards = document.querySelector('main .grid').getBoundingClientRect();
      return title.left === cards.left && title.right === cards.right;
    })()`), 'Tool cards and heading share both edges');
    assert.equal(await evaluate(ratesLoaded), false, 'the directory ignores the retired tool query parameter');
    await navigate('/app/tools?fixture=1');
    await until(txt('当前没有启用的工具'));
    await assertCenteredContent(evaluate, '[data-content-width="settings"]');
    assert.equal(await evaluate(`!!${rail}`),false);
    assert.equal(await evaluate("performance.getEntriesByType('resource').some(r=>r.name.includes('/ToolsPage-') || new URL(r.name).pathname.endsWith('/ToolsPage.tsx'))"),false);
    await evaluate("[...document.querySelectorAll('button')].find(e=>e.textContent.trim()==='前往功能管理').click()");
    await until(txt('至少需要连接一个支持运费查询的物流服务。'));
    assert.equal(await evaluate("document.querySelector('[aria-label=启用运费查询]').matches(':disabled,[data-disabled],[aria-disabled=true]')"),true);
    await navigate('/app/settings/features?fixture=1&carrier=1');
    await until("!!document.querySelector('#shipping-origin-country') && !!document.querySelector('[aria-label=FedEx] img')");
    assert.equal(await evaluate(`!!${rail}`),false);
    assert.equal(await evaluate("!!document.querySelector('#shipping-origin-postal')"),false);
    assert.equal(await evaluate("!!document.querySelector('#shipping-origin-city')"),false);
    const pickOrigin=async (query,code)=>{
      await evaluate("document.querySelector('#shipping-origin-country').closest('[data-slot=input-group]').querySelector('[data-slot=combobox-clear]')?.click()");
      await until("document.querySelector('#shipping-origin-country')?.value===''");
      await evaluate("document.querySelector('#shipping-origin-country').focus()");
      await call('Input.insertText',{text:query});
      await until(`[...document.querySelectorAll('[role=option]')].some(e=>e.textContent.trim().endsWith(${JSON.stringify(code)}))`);
      await evaluate(`[...document.querySelectorAll('[role=option]')].find(e=>e.textContent.trim().endsWith(${JSON.stringify(code)})).click()`);
    };
    await pickOrigin('香港','HK');
    await until("!!document.querySelector('#shipping-origin-city')");
    assert.equal(await evaluate("!!document.querySelector('#shipping-origin-postal')"),false);
    await evaluate("(()=>{const el=document.querySelector('#shipping-origin-city');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'Kowloon');el.dispatchEvent(new Event('input',{bubbles:true}));})()");
    assert.equal(await evaluate("[...document.querySelectorAll('button')].some(e=>e.textContent.trim()==='保存设置')"),false);
    await evaluate("document.querySelector('#shipping-origin-city').focus()");
    await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
    await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
    await until("window.fixtureShippingSettings.originCountry==='HK' && !document.querySelector('[aria-label=启用运费查询]').matches('[aria-busy=true]')");
    assert.equal(await evaluate("window.fixtureShippingSettings.originCity"),'Kowloon');
    assert.equal(await evaluate("window.fixtureShippingSettings.originPostalCode"),null);
    await pickOrigin('AE','AE');
    await until("!!document.querySelector('#shipping-origin-city')");
    assert.equal(await evaluate("document.querySelector('#shipping-origin-city').value"),'');
    await pickOrigin('China','CN');
    await until("!!document.querySelector('#shipping-origin-postal')");
    assert.equal(await evaluate("!!document.querySelector('#shipping-origin-city')"),false);
    assert.equal(await evaluate("!!document.querySelector('#shipping-origin-state')"),false);
    await evaluate("(()=>{const el=document.querySelector('#shipping-origin-postal');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'518000');el.dispatchEvent(new Event('input',{bubbles:true}));})()");
    await until("!document.querySelector('[aria-label=启用运费查询]').matches(':disabled,[data-disabled],[aria-disabled=true]')");
    await evaluate("window.fixtureShippingWriteFailure=true; document.querySelector('[aria-label=启用运费查询]').click()");
    await until(txt('未能保存功能设置，请确认物流集成及设置状态后重试。'));
    assert.equal(await evaluate("window.fixtureShippingSettings.enabled"),false);
    assert.equal(await evaluate(`!!${rail}`),false);
    await evaluate("window.fixtureShippingWriteFailure=false; document.querySelector('[aria-label=启用运费查询]').click()");
    await until(`!!${rail}`);
    assert.equal(await evaluate("window.fixtureShippingSettings.originCountry"),'CN');
    assert.equal(await evaluate("window.fixtureShippingSettings.originPostalCode"),'518000');
    await evaluate(`${rail}.click()`);
    await until(txt('比较多家物流运费与时效'));
    await until("performance.getEntriesByType('resource').some(r=>r.name.includes('/ToolsPage-') || new URL(r.name).pathname.endsWith('/ToolsPage.tsx'))");
    assert.equal(await evaluate(ratesLoaded), false, 'directory must not load the quote form');
    await openTool('打开运费查询');
    await until(txt('查询条件'));
    assert.equal(await evaluate('location.pathname + location.search'), '/app/tools/shipping-rates');
    assert.equal(await evaluate(`${rail}.getAttribute('aria-current')`), 'page');
    await evaluate('history.back()');
    await until("location.pathname==='/app/tools' && !!document.querySelector('main h2')");
    await evaluate('history.forward()');
    await until(txt('查询条件'));
    await evaluate("document.querySelector('button[aria-label=返回工具]').click()");
    await until("location.pathname==='/app/tools' && !!document.querySelector('main h2')");
    await evaluate("document.querySelector('button[aria-label=设置]').click()");
    await until(`!!document.querySelector('${nav}')`);
    await click('功能管理');
    await until("document.querySelector('[aria-label=启用运费查询]')?.getAttribute('aria-checked')==='true'");
    await evaluate("document.querySelector('[aria-label=启用运费查询]').click()");
    await until(`!${rail}`);
    assert.equal(await evaluate("window.fixtureShippingSettings.enabled"),false);
    assert.equal(await evaluate("settingsRequests.filter(p=>p==='/api/account/tools/shipping-rates').length"),0);
    await navigate('/app/settings/features?fixture=1&carrier=all');
    await until("!!document.querySelector('#shipping-origin-postal') && ['FedEx','UPS','云途'].every(name=>!!document.querySelector('[aria-label='+name+'] img'))");
    assert.equal(await evaluate("document.querySelector('#shipping-origin-postal').value"),'528000');
    assert.equal(await evaluate("!!document.querySelector('#shipping-origin-city') || !!document.querySelector('#shipping-origin-state') || document.body.innerText.includes('其他地址信息')"),false);
    await evaluate("(()=>{const el=document.querySelector('#shipping-origin-postal');el.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'528001');el.dispatchEvent(new Event('input',{bubbles:true}));})()");
    // A real pointer click while the postal field owns focus must save the
    // edited address and enablement together, not drop the switch click on blur.
    const originSwitch = await evaluate("(()=>{const r=document.querySelector('[aria-label=启用运费查询]').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()");
    await call('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...originSwitch});
    await call('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...originSwitch});
    await until("window.fixtureShippingSettings.enabled && window.fixtureShippingSettings.originPostalCode==='528001'");
    assert.equal(await evaluate("window.fixtureShippingSettings.originCity"),'Foshan');
    assert.equal(await evaluate("window.fixtureShippingSettings.originStateProvince"),'GD');
    await navigate('/app/settings/features?fixture=1&carrier=1&member=1');
    await until(txt('仅管理员可以管理功能配置。'));
    assert.equal(await evaluate("document.querySelector('[aria-label=启用运费查询]').matches(':disabled,[data-disabled],[aria-disabled=true]')"),true);
    assert.equal(await evaluate(`!!${rail}`),false);
    console.info('SHIPPING_TOOLS_GATE_PASS');
  } else if (webdavOnly) {
    assert.ok(webAccountOnly, 'WebDAV UI verification requires the web account fixture');
    const rail = `document.querySelector('button[aria-label="工具"]')`;
    const standalone = `document.querySelector('.workspace-rail-route[aria-label="WebDAV"]')`;
    const webdavLoaded = "performance.getEntriesByType('resource').some(r=>r.name.includes('/WebDavPage-') || new URL(r.name).pathname.endsWith('/WebDavPage.tsx'))";

    // 1. The WebDAV page has its own gate, independent of shipping.
    await navigate('/app/tools/webdav?fixture=1');
    await until(txt('WebDAV 服务尚未启用。'));
    await assertCenteredContent(evaluate, '[data-content-width="settings"]');
    assert.equal(await evaluate(`!!${rail}`), false);
    assert.equal(await evaluate(`!!${standalone}`), false);
    assert.equal(await evaluate(webdavLoaded), false, 'disabled WebDAV direct route must not load WebDavPage module');
    assert.equal(await evaluate("settingsRequests.some(p => p.startsWith('/api/account/webdav/') && p !== '/api/account/webdav/settings')"), false, 'disabled WebDAV must not request files/credentials/activity');
    await navigate('/app/tools/webdav?fixture=1&webdav-enabled');
    await until(txt('服务运行中'));
    await assertCenteredContent(evaluate, 'main [data-content-width="page"]');
    const desktopSize = await evaluate('({ width: innerWidth, height: innerHeight })');
    for (const width of [375, 320]) {
      await call('Emulation.setDeviceMetricsOverride', { width, height: 568, deviceScaleFactor: 1, mobile: false });
      await until(`(() => {
        const main = document.querySelector('main');
        const bounds = main.getBoundingClientRect();
        const tabs = [...main.querySelectorAll('[role=tab]')];
        return innerWidth === ${width} && tabs.length === 3 && main.scrollWidth <= main.clientWidth &&
          tabs.every(tab => {
            const rect = tab.getBoundingClientRect();
            return rect.width > 0 && rect.left >= bounds.left && rect.right <= bounds.right && tab.scrollWidth <= tab.clientWidth;
          });
      })()`);
    }
    await call('Emulation.setDeviceMetricsOverride', { ...desktopSize, deviceScaleFactor: 1, mobile: false });
    await until(`innerWidth === ${desktopSize.width} && !!${rail}`);
    assert.equal(await evaluate('location.pathname'), '/app/tools/webdav');
    assert.equal(await evaluate(`${rail}.getAttribute('aria-current')`), 'page');
    assert.equal(await evaluate(`!!${standalone}`), false);
    assert.equal(await evaluate("performance.getEntriesByType('resource').some(r=>r.name.includes('/ToolsPage-') || r.name.includes('/ShippingRatePage-'))"), false);
    await evaluate(`${rail}.click()`);
    await until("location.pathname==='/app/tools' && !!document.querySelector('main h2')");
    assert.deepEqual(await evaluate("[...document.querySelectorAll('main h2')].map(h=>h.textContent)"), ['WebDAV']);

    // 2. When R2 is unconfigured, WebDAV feature switch is disabled with explicit state.
    await navigate('/app/settings/features?fixture=1&r2-missing=1');
    await until(txt('尚未配置 Cloudflare R2 私有存储，无法启用。'));
    assert.equal(await evaluate('document.querySelector(\'[aria-label="启用 WebDAV"]\').matches(":disabled,[data-disabled],[aria-disabled=true]")'), true);

    // 3. WebDAV by itself enables the shared Tools entry without a reload.
    await navigate('/app/settings/features?fixture=1');
    await until('!!document.querySelector(\'[aria-label="启用 WebDAV"]\') && !document.querySelector(\'[aria-label="启用 WebDAV"]\').matches(":disabled,[data-disabled],[aria-disabled=true]")');
    assert.equal(await evaluate(`!!${rail}`), false);
    await evaluate('document.querySelector(\'[aria-label="启用 WebDAV"]\').click()');
    await until(`window.fixtureWebDavSettings.enabled === true && !!${rail}`);

    const orderOk = await evaluate(`(() => {
      const labels = [...document.querySelectorAll('button[aria-label]')].map(b => b.getAttribute('aria-label'));
      const tasksIdx = labels.indexOf('任务');
      const toolsIdx = labels.indexOf('工具');
      const davIdx = labels.indexOf('WebDAV');
      const settingsIdx = labels.indexOf('设置');
      return tasksIdx >= 0 && toolsIdx > tasksIdx && settingsIdx > toolsIdx && davIdx === -1;
    })()`);
    assert.equal(orderOk, true, 'only Tools belongs between Tasks and Settings');
    await evaluate(`${rail}.click()`);
    await until(txt('远程文件同步与备份'));
    assert.equal(await evaluate(txt('比较多家物流运费与时效')), false);
    assert.equal(await evaluate(webdavLoaded), false);
    await openTool('打开 WebDAV');
    await until("location.pathname==='/app/tools/webdav' && document.body.innerText.includes('服务运行中')");
    await evaluate("document.querySelector('button[aria-label=返回工具]').click()");
    await until("location.pathname==='/app/tools' && !!document.querySelector('main h2')");

    // 4. Open Tools overview with Shipping + WebDAV enabled, verify both cards render, then open WebDAV.
    await navigate('/app/settings/features?fixture=1&carrier=all');
    await until('!!document.querySelector(\'[aria-label="启用运费查询"]\') && !document.querySelector(\'[aria-label="启用运费查询"]\').matches(":disabled,[data-disabled],[aria-disabled=true]") && !!document.querySelector(\'[aria-label="启用 WebDAV"]\') && !document.querySelector(\'[aria-label="启用 WebDAV"]\').matches(":disabled,[data-disabled],[aria-disabled=true]")');
    await evaluate('document.querySelector(\'[aria-label="启用运费查询"]\').click()');
    await evaluate('document.querySelector(\'[aria-label="启用 WebDAV"]\').click()');
    await until(`window.fixtureShippingSettings.effectiveEnabled === true && window.fixtureWebDavSettings.enabled === true && !!${rail}`);
    assert.equal(await evaluate(`!!${standalone}`), false);
    await evaluate('document.querySelector(\'button[aria-label="工具"]\').click()');
    await until("location.pathname==='/app/tools'");
    await until(txt('比较多家物流运费与时效'));
    await until(txt('远程文件同步与备份'));
    await until(txt('R2 私有存储'));
    assert.equal(await evaluate("!!document.querySelector('main button[aria-label=打开保险箱]')"), false);
    await openTool('打开 WebDAV');
    await until("location.pathname==='/app/tools/webdav' && document.body.innerText.includes('服务运行中')");
    assert.equal(await evaluate(txt('128.0 KB')), true);
    await until(txt('Tampermonkey'));
    await evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Tampermonkey').click()");
    await until(txt('scripts.json'));
    await evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('根目录')).click()");
    await until(txt('Clash'));

    // 5. The generated value is in a masked, read-only field until the dialog closes.
    await evaluate("[...document.querySelectorAll('[role=tab]')].find(b=>b.textContent.includes('访问凭据')).click()");
    await until("[...document.querySelectorAll('button')].some(b=>b.textContent.includes('创建凭据'))");
    await evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('创建凭据')).click()");
    await until("!!document.querySelector('#webdav-cred-app')");
    await evaluate("(()=>{const el=document.querySelector('#webdav-cred-app');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'Clash Verge');el.dispatchEvent(new Event('input',{bubbles:true}));})()");
    await evaluate("[...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent.trim()==='创建凭据').click()");
    await until(txt('应用凭据已生成'));
    const field = "document.querySelector('#webdav-generated-password')";
    const resultDialog = `${field}.closest('[role=dialog]')`;
    assert.ok(await evaluate(`${field}.readOnly && ${field}.type === 'password' && ${field}.value === 'abcd-efgh-ijkl-mnop-qrst-uvwx'`));
    assert.ok(await evaluate(`parseFloat(getComputedStyle(${resultDialog}.querySelector('[data-slot=dialog-header]')).paddingLeft) > 0`),
      'WebDAV dialog header must retain its inset');
    await evaluate(`[...${resultDialog}.querySelectorAll('button')].find(b=>b.textContent.trim()==='完成').click()`);
    await until(`!${field}`);
    await until("document.body.innerText.includes('Clash Verge')");
    assert.equal(await evaluate(txt('abcd-efgh-ijkl-mnop-qrst-uvwx')), false, 'app password must not remain visible after closing one-time modal');

    // 6. Switch to 活动记录 tab and verify audit entries render.
    await evaluate("[...document.querySelectorAll('[role=tab]')].find(b=>b.textContent.includes('活动记录')).click()");
    await until(txt('/Tampermonkey/scripts.json'));

    // 7. System status page shows WebDAV status.
    await evaluate("document.querySelector('button[aria-label=设置]').click()");
    await until(`!!document.querySelector('${nav}')`);
    await click('系统状态');
    await until(txt('WebDAV 服务'));
    await until(txt('协议服务状态'));
    assert.equal(await evaluate(txt('运行正常')), true);
    assert.equal(await evaluate(txt('活跃凭据 1 个')), true);
    assert.equal(await evaluate(txt('R2 存储连接')), true);

    // 8. Disabling one service leaves Tools available for the other.
    await click('功能管理');
    await until('document.querySelector(\'[aria-label="启用 WebDAV"]\')?.getAttribute("aria-checked")==="true"');
    await evaluate('document.querySelector(\'[aria-label="启用 WebDAV"]\').click()');
    await until(`window.fixtureWebDavSettings.enabled === false && !!${rail}`);
    await evaluate(`${rail}.click()`);
    await until(txt('比较多家物流运费与时效'));
    assert.equal(await evaluate(txt('远程文件同步与备份')), false);
    await navigate('/app/tools/webdav?fixture=1&carrier=all&shipping-enabled');
    await until(txt('WebDAV 服务尚未启用。'));
    await until(txt('返回工具'));
    assert.equal(await evaluate(`!!${rail}`), true);
    assert.equal(await evaluate(`${rail}?.getAttribute('aria-current')`), 'page');
    assert.equal(await evaluate(`!!${standalone}`), false);
    assert.equal(await evaluate(webdavLoaded), false);

    // 9. Ordinary non-admin user cannot modify WebDAV toggle.
    await navigate('/app/settings/features?fixture=1&member=1');
    await until(txt('仅管理员可以修改 WebDAV 功能开关。'));
    assert.equal(await evaluate('document.querySelector(\'[aria-label="启用 WebDAV"]\').matches(":disabled,[data-disabled],[aria-disabled=true]")'), true);
    console.info('WEBDAV_SETTINGS_AND_UI_PASS');
  } else if (vaultwardenOnly) {
    assert.ok(accountOnly, 'Vaultwarden requires authenticated account fixture');
    const modeQuery = desktopAccountOnly ? '?desktop=1' : '?fixture=1';
    const rail = "document.querySelector('button[aria-label=工具]')";
    const standalone = "document.querySelector('button[aria-label=保险库],button[aria-label=保险箱]')";
    const openVault = async () => {
      await until(`!!${rail} && location.pathname==='/app/home'`);
      assert.equal(await evaluate(`!!${standalone}`), false);
      await evaluate(`${rail}.click()`);
      await openTool('打开保险箱');
      await until("location.pathname==='/app/tools/vault'");
      assert.equal(await evaluate(`${rail}.getAttribute('aria-current')`), 'page');
    };
    const loadedPage = "performance.getEntriesByType('resource').some(r=>r.name.includes('/VaultPage-'))";
    const vaultRequests = () => evaluate("settingsRequests.filter(p=>p.includes('vaultwarden'))");
    const mailReads = () => evaluate("settingsRequests.filter(p=>p==='/api/mail/accounts').length");
    await navigate('/app/tools/vault' + modeQuery);
    await until("location.pathname==='/app/home' && Boolean(document.querySelector('button[aria-label=邮件中心]'))");
    assert.equal(await evaluate(`!!${rail}`), false);
    assert.equal(await evaluate(`!!${standalone}`), false);
    assert.equal(await evaluate(loadedPage), false, 'disabled direct route may not download vault page');
    assert.deepEqual(await vaultRequests(), []);
    await until("settingsRequests.includes('/api/mail/accounts')");
    await wait(300);
    const initialMailReads = await mailReads();
    await evaluate("window.fixtureVaultwardenOrigin='https://vault.example.test'; window.dispatchEvent(new Event('getrich:vaultwarden-configuration-changed'))");
    await openVault();
    await until(txt('此服务地址暂不支持原生密码管理'));
    assert.equal(await evaluate(loadedPage),true);
    assert.equal(await evaluate("!!document.querySelector('iframe[title=密码保险库]')"),false,'native client may never use an iframe');
    assert.equal(await evaluate("!!document.querySelector('input[type=password]')"),false,'disabled native build must not collect the master password');
    await evaluate("window.fixtureVaultwardenOrigin='http://127.0.0.1:8222'; window.dispatchEvent(new Event('getrich:vaultwarden-configuration-changed'))");
    await openVault();
    await until(txt('当前 HTTP 服务仅用于探活'));
    assert.equal(await evaluate("!!document.querySelector('iframe[title=密码保险库]')"),false);
    await evaluate("window.fixtureVaultwardenOrigin='https://vault.example.test/vault'; window.dispatchEvent(new Event('getrich:vaultwarden-configuration-changed'))");
    await openVault();
    await evaluate('history.back()');
    await until("location.pathname==='/app/tools' && !!document.querySelector('main button[aria-label=打开保险箱]')");
    await evaluate('history.forward()');
    await until("location.pathname==='/app/tools/vault'");
    await until(txt('此服务地址暂不支持原生密码管理'));
    assert.deepEqual(await vaultRequests(), []);
    assert.equal(await mailReads(), initialMailReads, 'vault activation must not refetch mail account directory');
    await call('Emulation.setDeviceMetricsOverride',{width:500,height:820,deviceScaleFactor:1,mobile:true});
    // The trigger is mounted even on desktop. Wait for the media-query
    // listener to replace the desktop rail before toggling the sheet.
    const trigger = `document.querySelector('button[aria-label=${desktopAccountOnly ? '展开主导航' : '打开导航'}]')`;
    await until(`!document.querySelector('[data-slot=sidebar-inner]') && !!${trigger}?.getClientRects().length`);
    await evaluate(`${trigger}.click()`);
    await until("!!document.querySelector('[role=dialog] button[aria-label=工具]')");
    assert.equal(await evaluate(`!!${standalone}`), false);
    await evaluate("document.querySelector('[role=dialog] button[aria-label=工具]').click()");
    await until("!document.querySelector('[role=dialog] button[aria-label=工具]')");
    await openTool('打开保险箱');
    await until("location.pathname==='/app/tools/vault'");

    await evaluate("window.fixtureVaultwardenOrigin=null; window.dispatchEvent(new Event('getrich:vaultwarden-configuration-changed'))");
    await until(`location.pathname==='/app/home' && !${rail}`);
    assert.deepEqual(await vaultRequests(), []);
    assert.equal(await mailReads(), initialMailReads, 'vault deactivation must not refetch mail account directory');
    await navigate('/app/tools/vault' + modeQuery + '&vault-enabled');
    await until("location.pathname==='/app/tools/vault'");
    await until(txt('此服务地址暂不支持原生密码管理'));
    await navigate('/app/tools' + modeQuery + '&vault-enabled&carrier=all&shipping-enabled&webdav-enabled');
    await until("document.querySelectorAll('main h2').length===3");
    assert.deepEqual(await evaluate("[...document.querySelectorAll('main h2')].map(h=>h.textContent)"), ['运费查询', 'WebDAV', '保险箱']);
    assert.equal(await evaluate(loadedPage), false, 'the directory must not download the vault page');
    console.info('Vaultwarden disabled direct route, lazy loading, mobile desktop navigation and enable/disable passed; vault requests=0; mail directory reads unchanged='+initialMailReads);
  } else if (startupOnly) {
    assert.ok(webAccountOnly, 'startup check requires the real web account API build');
    const loader = 'document.querySelector(\'main[aria-label="正在加载工作台"]\')';
    await navigate('/app/settings/mail');
    await until(`Boolean(${loader}?.querySelector('[data-slot=spinner]')) && typeof releaseFixtureSession==='function'`);
    await until("performance.getEntriesByType('resource').some(r=>/\\/App-[^/]+\\.js$/.test(r.name))");
    assert.deepEqual(await applicationRequests(), ['/api/account/session'], 'private page API must not run before session confirmation');
    assert.equal(await evaluate(`!!${loader} && !document.querySelector('[aria-label="设置分类"]')`), true);
    await evaluate('releaseFixtureSession(200)');
    await until(heading('发送设置'));
    await reload();
    await until(`Boolean(${loader}?.querySelector('[data-slot=spinner]')) && typeof releaseFixtureSession==='function'`);
    assert.deepEqual(await applicationRequests(), ['/api/account/session']);
    await evaluate('releaseFixtureSession(401)');
    await until("location.pathname==='/sign-in' && !document.querySelector('main[aria-label=正在加载工作台]')");
    assert.equal(await evaluate("!!document.querySelector('[aria-label=设置分类]')"), false);
    console.info('Refresh: descriptive startup spinner, shell preloaded during session verification, private APIs gated; unauthorized refresh returns to sign-in.');
    process.exitCode = 0;
  } else if (accountOnly) {
    const prefPath = '/api/account/mail-preferences';
    const modeQuery = desktopAccountOnly ? '?desktop=1' : '?fixture=1';
    const option = label => `document.querySelector('button[aria-label^="${label}："]')`;
    const undo = option('撤销发送');
    await navigate('/app/settings/mail' + modeQuery);
    await until(heading('发送设置'));
    const titleBar = 'document.querySelector("[aria-label=窗口标题栏]")';
    assert.equal(await evaluate(`Boolean(${titleBar})`), desktopAccountOnly);
    const backgrounds = await evaluate(`(() => {
      const html = document.documentElement;
      const wasDark = html.classList.contains('dark');
      try {
        return [false, true].map(dark => {
          html.classList.toggle('dark', dark);
          const root = document.getElementById('root');
          const base = getComputedStyle(root);
          const layers = [...document.querySelectorAll('.desktop-window, [data-slot=sidebar-wrapper], [data-slot=sidebar-inner]')];
          return {
            gradient: base.backgroundImage.includes('radial-gradient'),
            unobstructed: layers.every(layer => {
              const style = getComputedStyle(layer);
              return style.backgroundImage === 'none' && style.backgroundColor === 'rgba(0, 0, 0, 0)';
            }),
          };
        });
      } finally {
        html.classList.toggle('dark', wasDark);
      }
    })()`);
    assert.deepEqual(backgrounds, [
      {gradient:true, unobstructed:true},
      {gradient:false, unobstructed:true},
    ], 'web and desktop must expose the same app background in both themes');
    const railTrigger = 'document.querySelector("[data-slot=sidebar-container] [data-sidebar=trigger]")';
    assert.equal(await evaluate(`Boolean(${railTrigger})`), !desktopAccountOnly);
    const checkRailSizes = async (railWidth, buttonWidth) => {
      const widths = await evaluate(`['[data-slot=sidebar-gap]', '.workspace-rail-route',
        '.workspace-rail-route svg', '#search svg'].map(selector =>
        document.querySelector(selector).getBoundingClientRect().width)`);
      assert.deepEqual(widths, [railWidth, buttonWidth, 18, 18], 'navigation and search icons share the same size on every platform');
    };
    if (desktopAccountOnly) await checkRailSizes(48, 32);
    else await checkRailSizes(56, 36);
    const checkWorkspaceEdges = async () => {
      const edges = await evaluate(`(() => {
        const panel = document.querySelector('[data-slot=sidebar-inset]').getBoundingClientRect();
        const bar = ${titleBar}?.getBoundingClientRect();
        const rail = document.querySelector('[data-slot=sidebar-inner]').getBoundingClientRect();
        return {
          margins: [panel.top - (bar?.bottom ?? 0), innerWidth - panel.right, innerHeight - panel.bottom],
          railOffset: bar ? rail.top - panel.top : null,
        };
      })()`);
      assert.deepEqual(edges.margins, desktopAccountOnly ? [0, 12, 12] : [12, 12, 12],
        'Windows title bar supplies the top spacing; web keeps all three margins');
      if (desktopAccountOnly) assert.equal(edges.railOffset, 0, 'rail and workspace start together');
    };
    await checkWorkspaceEdges();
    if (desktopAccountOnly) {
      const control = label => `${titleBar}.querySelector("button[aria-label=${label}]")`;
      assert.equal(await evaluate(`${titleBar}.getBoundingClientRect().height`), 40);
      const brandEnd = await evaluate(`${titleBar}.querySelector('[data-slot=desktop-brand]').getBoundingClientRect().right`);
      const navButtons = await evaluate(`[...${titleBar}.querySelectorAll('button')].slice(0, 3)
        .map(button => {
          const {x, width} = button.getBoundingClientRect();
          return [x - ${brandEnd}, width, button.querySelector('svg').getBoundingClientRect().width];
        })`);
      assert.deepEqual(navButtons, [[12, 28, 16], [48, 28, 16], [84, 28, 16]]);
      assert.ok(await evaluate(`['[data-slot=desktop-brand] img', '.workspace-rail-route', '#search', '[aria-label=账户菜单]'].every(selector => {
        const {x, width} = document.querySelector(selector).getBoundingClientRect();
        return x + width / 2 === 24;
      })`), 'sidebar controls must line up with the leading brand icon');
      assert.ok(await evaluate(`['sidebar-wrapper','sidebar-container'].every(slot => {
        const bounds = document.querySelector('[data-slot=' + slot + ']').getBoundingClientRect();
        return bounds.top === ${titleBar}.getBoundingClientRect().bottom && bounds.bottom === innerHeight;
      })`), 'workspace and fixed navigation must fit below the title bar');
      await evaluate(`${control('展开主导航')}.click()`);
      await until('!!document.querySelector("[data-slot=sidebar][data-state=expanded]")');
      await checkWorkspaceEdges();
      await evaluate(`${control('收起主导航')}.click()`);
      await until('!!document.querySelector("[data-slot=sidebar][data-state=collapsed]")');
      await checkWorkspaceEdges();
      assert.ok(await evaluate(`${control('后退')}.disabled && ${control('前进')}.disabled`));
      await click('通知');
      await until(`location.pathname === '/app/settings/notifications' && !${control('后退')}.disabled`);
      await evaluate(`${control('后退')}.click()`);
      await until(`location.pathname === '/app/settings/mail' && !${control('前进')}.disabled`);
      await evaluate(`${control('前进')}.click()`);
      await until(`location.pathname === '/app/settings/notifications' && ${control('前进')}.disabled`);
      await evaluate(`${control('后退')}.click()`);
      await until(heading('发送设置'));
      await evaluate(`${control('最大化')}.click()`);
      await until(`Boolean(${control('还原')})`);
      await checkWorkspaceEdges();
      await evaluate(`${control('还原')}.click()`);
      await until(`Boolean(${control('最大化')})`);
      await checkWorkspaceEdges();
    }
    await until(`${undo}?.textContent.includes('10 秒') && !${undo}.disabled`);
    for (const label of ['默认发件账户','默认回复方式','默认发送动作','加载外链图片']) {
      assert.equal(await evaluate(`Boolean(${option(label)}) && !${option(label)}.disabled`), true, label);
    }
    assert.ok((await applicationRequests()).includes(prefPath));
    assert.equal(await evaluate("document.querySelector('[aria-label=阻止邮件追踪]')?.getAttribute('aria-checked')"), 'false');
    await evaluate(undo + '.click()');
    const choose = "[...document.querySelectorAll('[role=menuitemradio]')].find(el=>el.textContent.trim()==='3 秒')";
    await until(`Boolean(${choose})`);
    await evaluate(choose + '.click()');
    await until(`${undo}?.textContent.includes('3 秒') && !${undo}.disabled`);
    assert.deepEqual(await evaluate('settingsPreferenceWrites'), [{mailUndoSendSeconds: 3}]);
    if (desktopAccountOnly) assert.deepEqual(await evaluate('fixtureEventSources'), [], 'desktop must not open browser SSE');
    await reload();
    await until(`${undo}?.textContent.includes('3 秒') && !${undo}.disabled`);
    assert.deepEqual(await evaluate('settingsPreferenceWrites'), [], 'restart reads the saved server value, without writing defaults');
    await navigate('/app/settings/notifications' + modeQuery);
    const notification = "document.querySelector('[aria-label=新邮件通知]')";
    await until(`${notification}?.getAttribute('aria-checked')==='false' && !${notification}.disabled`);
    await evaluate(notification + '.click()');
    await until(`${notification}?.getAttribute('aria-checked')==='true' && !${notification}.disabled`);
    assert.deepEqual(await evaluate('settingsPreferenceWrites'), [{mailNotificationsEnabled:true}]);
    await reload();
    await until(`${notification}?.getAttribute('aria-checked')==='true' && !${notification}.disabled`);
    assert.deepEqual(await evaluate('settingsPreferenceWrites'), []);
    if (desktopAccountOnly) {
      const toggle = "document.querySelector('[role=switch][aria-label=桌面通知]:not([data-disabled])')";
      await until(`${toggle} && !${toggle}.disabled && ${toggle}.getAttribute('aria-checked')==='false'`);
      await evaluate(toggle+'.click()');
      await until(`${toggle}?.getAttribute('aria-checked')==='true' && !${toggle}.disabled`);
      assert.deepEqual(await evaluate('settingsPreferenceWrites'), [{browserNotificationsEnabled:true}]);
      const sources = ['新邮件通知', 'Chat 私信通知', '任务提醒'];
      for (const enabled of [false, true]) {
        for (const label of sources) {
          const control = `document.querySelector('[role=switch][aria-label="${label}"]')`;
          await until(`${control}?.getAttribute('aria-checked')==='${!enabled}' && !${control}.disabled`);
          await evaluate(control+'.click()');
          await until(`${control}?.getAttribute('aria-checked')==='${enabled}' && !${control}.disabled`);
        }
        await until(`fixtureNotificationListeners().every(count=>count===${Number(enabled)})`);
      }
      await evaluate("[...document.querySelectorAll('button')].find(e=>e.textContent.trim()==='发送测试通知').click()");
      await until("fixtureWindowsAlerts.length === 1 && fixtureWindowsAlerts[0].test===true");
      const sessionRequests = "settingsRequests.filter(p=>p==='/api/account/session').length";
      const initialSessions = await evaluate(sessionRequests);
      await evaluate("window.fixtureWindowFocused=false;window.dispatchEvent(new Event('blur'))");
      await until("fixtureWindowsClaims.length === 3 && fixtureWindowsAlerts.length===3");
      assert.equal(await evaluate(sessionRequests),initialSessions+1);
      assert.deepEqual(await evaluate('fixtureWindowsAlerts[1]'), {
        eventId:'f'.repeat(32), title:'林悦  sender@example.test', body:'打样确认\n请确认样品。', path:'/app/mail', sound:false,
      });
      assert.deepEqual(await evaluate('fixtureEventSources'),[]);
      assert.equal(await evaluate("settingsRequests.some(p=>p.includes('mail-push') || p.includes('notification-preview'))"),false);
      await evaluate("window.fixtureWindowFocused=true;window.dispatchEvent(new Event('focus'))");
      await until("document.querySelector('[data-event=mailReceived]')?.textContent.includes('收到新邮件')");
      assert.equal(await evaluate("document.querySelectorAll('[data-event=mailReceived]').length"),1);
      assert.equal(await evaluate("fixtureWindowsAlerts.length"),3);
      await evaluate("window.fixtureClickNotification('https://example.test/')");
      assert.equal(await evaluate('location.pathname'),'/app/settings/notifications');
      await evaluate("window.fixtureClickNotification('f'.repeat(32))");
      await until("location.pathname==='/app/mail'");
      await evaluate("history.back()");
      await until("location.pathname==='/app/settings/notifications'");
      await evaluate("window.fixtureClickNotification('f'.repeat(32))");
      assert.equal(await evaluate('location.pathname'),'/app/settings/notifications', 'a second click must not reopen the thread');
    }
    await navigate('/app/settings/webhook' + modeQuery);
    await until(txt('配置 Gmail'));
    await navigate('/app/settings/webhook' + modeQuery + '&member=1');
    await until(txt('请联系管理员配置 Gmail 集成。'));
    assert.equal(await evaluate("[...document.querySelectorAll('a,button')].some(el=>el.textContent.trim()==='配置 Gmail')"), false);
    await navigate('/app/settings/mail' + modeQuery + '&prefs-write-denied=1');
    await until(`${undo}?.textContent.includes('3 秒') && !${undo}.disabled`);
    await evaluate(undo+'.click()');
    const denied = "[...document.querySelectorAll('[role=menuitemradio]')].find(el=>el.textContent.trim()==='10 秒')";
    await until(`Boolean(${denied})`);
    await evaluate(denied+'.click()');
    await until(txt('未能保存邮件偏好，请重试。'));
    assert.equal(await evaluate(`${undo}?.textContent.includes('3 秒')`), true);
    assert.deepEqual(await evaluate('settingsPreferenceWrites'), [{mailUndoSendSeconds:10}]);
    await navigate('/app/settings/mail' + modeQuery + '&prefs-unavailable=1');
    await until(txt('未能加载邮件设置。'));
    assert.equal(await evaluate(undo + '?.disabled'), true);
    assert.deepEqual(await evaluate('settingsPreferenceWrites'), []);
    if (webAccountOnly) await verifyLabelDialog();
    if (desktopAccountOnly) {
      await call('Emulation.setUserAgentOverride', {
        userAgent: (await evaluate('navigator.userAgent')).replace(/\([^)]+\)/, '(Macintosh; Intel Mac OS X 10_15_7)'),
      });
      await navigate('/app/settings/mail' + modeQuery);
      await until(heading('发送设置'));
      assert.equal(await evaluate(`${titleBar}.getBoundingClientRect().height`), 32);
      assert.ok(await evaluate(`${titleBar}.querySelector('[aria-label=前进]').getBoundingClientRect().right <
        ${titleBar}.querySelector('[data-slot=desktop-brand]').getBoundingClientRect().left`));
      await checkRailSizes(64, 36);
    }
    await verifySettingsCentering(modeQuery);
    console.info((desktopAccountOnly ? 'Desktop' : 'Web') + ' mail and notification settings: non-default server values, enabled controls, exactly one PATCH per change, reload persistence, admin/member boundary, denied write and failed-read lock.' + (desktopAccountOnly ? ' No Web SSE.' : ''));
    process.exitCode = 0;
  } else {
  const scripts = await (async () => {
    await navigate('/app/settings/account');
    await until(heading('个人资料'));
    await until('settingsRequests.length >= 4');
    return evaluate(`performance.getEntriesByType('resource').filter(r => /\\.js$/.test(r.name))
      .map(r => ({ name: new URL(r.name).pathname.split('/').at(-1), decodedBytes: r.decodedBodySize }))`);
  })();
  const cold = { jsFiles: scripts.length, decodedBytes: scripts.reduce((n, x) => n + x.decodedBytes, 0),
    settingsScript: scripts.find(x => x.name.startsWith('SettingsPage-')), applicationRequests: await applicationRequests() };
  console.info('cold account:', JSON.stringify(cold));
  assert.ok(cold.settingsScript?.decodedBytes > 0, 'benchmark requires a production-configured Vite preview');
  if (!measureOnly) {
    assert.ok(cold.settingsScript.decodedBytes < 80_000, 'account includes unrelated settings modules');
    assert.ok(!scripts.some(({ name }) => /^(?:ConnectionsSettings|ChannelSettings|MailboxSettings|CRMSettings|DesktopSettings|NotificationSettings|ShippingSettingsDialogs|CommerceSettingsDialogs)-/.test(name)),
      'an unselected settings module loaded for Account');
    const unexpectedStartupAssets = scripts.map(({ name }) => name).filter((name) =>
      /^(?:GlobalSearch|WorkbenchAssistant|DesktopUpdateDialog|ContactProfile)-/.test(name) ||
      (name.startsWith('validation-registry-') && !/^validation-registry-(?:account|mail|webdav)\.gen-/.test(name)),
    );
    assert.deepEqual(unexpectedStartupAssets, [], 'account landing loaded unopened feature code or API validator families');
    assert.ok(!cold.applicationRequests.includes('/api/account/integrations/lifecycle'), 'directory should not request the service catalog');
    assert.ok(!cold.applicationRequests.includes('/api/account/chat/inbox/configuration'), 'channel settings fetched with Account');
    assert.ok(!cold.applicationRequests.some((path) => path.startsWith('/api/account/crm/')), 'settings cold start must not request CRM data');


    // Stall the section asset, not the whole page, to prove navigation remains usable.
    const paused = [];
    socket.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.method === 'Fetch.requestPaused') paused.push(msg.params.requestId);
    });
    await call('Fetch.enable', { patterns: [{ urlPattern: origin + '/assets/ConnectionsSettings-*.js' }] });
    await click('服务连接');
    await until(heading('服务连接'));
    await until('document.querySelector(\'[aria-label="正在加载此项设置"]\') !== null');
    assert.equal(await evaluate(`document.querySelector('${nav}') !== null`), true);
    assert.equal((await applicationRequests()).includes('/api/account/integrations/lifecycle'), false);
    await click('安全');
    await until(heading('安全'));
    await call('Fetch.disable');
    await click('服务连接');
    await until('settingsRequests.includes("/api/account/integrations/lifecycle")');
    assert.ok(paused.length > 0, 'browser should fetch the split section only on first visit');
    await evaluate('history.back()');
    await until(heading('安全'));
    await evaluate('history.forward()');
    await until(heading('服务连接'));
    assert.equal((await applicationRequests()).filter(x => x === '/api/account/integrations/lifecycle').length, 1,
      'back/forward must reuse fresh section data');

    const assistantReads = () => evaluate('settingsRequests.filter(path => path.startsWith("/api/account/agent/"))');
    assert.deepEqual(await assistantReads(), [], 'opening Settings never starts hidden assistant requests');
    const assistantButton = 'document.querySelector(\'button[aria-label="招财 AI"]\')';
    await evaluate(assistantButton + '.click()');
    await until('settingsRequests.filter(path => path.startsWith("/api/account/agent/")).length === 3');
    await until("performance.getEntriesByType('resource').some(r => r.name.includes('/WorkbenchAssistant-'))");
    await until("performance.getEntriesByType('resource').some(r => r.name.includes('/validation-registry-assistant.gen-'))");
    const firstAssistantRead = await assistantReads();
    assert.deepEqual([...firstAssistantRead].sort(), [
      '/api/account/agent/preferences', '/api/account/agent/providers', '/api/account/agent/sessions',
    ]);
    await evaluate('document.querySelector(\'button[aria-label="收起上下文面板"]\').click()');
    await evaluate(assistantButton + '.click()');
    await until(assistantButton + '.getAttribute("aria-pressed")==="true"');
    assert.deepEqual(await assistantReads(), firstAssistantRead, 'reopening a fresh assistant only reuses existing reads');

    const input = "document.querySelector('input[aria-label=搜索工作台]')";
    const searchButton = "document.querySelector('button[aria-label=搜索],button[aria-label=全局搜索]')";
    const typeCrm = (value) => evaluate(`(() => {
      const input = ${input};
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(value)});
      input.dispatchEvent(new Event('input',{bubbles:true}));
    })()`);
    await until(`!!${searchButton}`);
    await evaluate(searchButton + '.click()');
    await until(`!!${input}`);
    assert.deepEqual(await evaluate('fixtureCrmQueries'), [], 'blank search shows modules without CRM network access');
    await typeCrm('延迟');
    await until('fixtureCrmQueries.includes("延迟")');
    await typeCrm('错误');
    await until('fixtureCrmAborted === true');
    await until(txt('未能搜索客户'));
    await typeCrm('包装');
    await until(txt('测试包装公司'));
    await until("performance.getEntriesByType('resource').some(r => r.name.includes('/validation-registry-crm.gen-'))");
    assert.deepEqual(await evaluate('fixtureCrmQueries'), ['延迟', '错误', '包装']);
    assert.ok(!(await applicationRequests()).includes('/api/account/crm/snapshot'));
    await evaluate(`document.querySelector('[data-workspace-row="00000000-0000-4000-8000-000000000099"]').click()`);
    await until("location.pathname.includes('00000000-0000-4000-8000-000000000099') && location.href.includes('company')");

    await call('Emulation.setDeviceMetricsOverride', { width: 520, height: 820, deviceScaleFactor: 1, mobile: false });
    await navigate('/app/settings');
    await until(`document.querySelector('${nav}') !== null`);
    assert.equal(await evaluate(heading('个人资料')), false, 'narrow directory must not mount hidden Account settings');
    await click('账号');
    await until(heading('个人资料'));
    await call('Emulation.clearDeviceMetricsOverride');
    await navigate('/app/mail');
    await until('settingsRequests.includes("/api/mail/accounts")');
    await until(`!!${searchButton}`);
    const mailReads = await applicationRequests();
    assert.ok(!mailReads.includes('/api/account/crm/snapshot'),
      'mail cold start must not request CRM snapshot: ' + mailReads.join(', '));
  }

  await navigate('/app/settings/desktop-general?desktop=1');
  await until(heading('桌面客户端常规'));
  await until('settingsNativeReads.includes("desktop_get_settings")');
  const initialNative = await nativeReads();
  console.info('desktop General IPC:', JSON.stringify(initialNative));
  if (!measureOnly) {
    const routeSpecific = ['desktop_get_settings', 'desktop_storage_stats', 'desktop_sync_status', 'desktop_about_info'];
    assert.deepEqual(initialNative.filter(x => routeSpecific.includes(x)), ['desktop_get_settings']);
    assert.ok(!(await applicationRequests()).some((path) => path.startsWith('/api/account/crm/')), 'desktop cold settings must not request CRM data');
    await click('数据与存储');
    await until('typeof releaseStorageStats === "function"');
    await click('本地同步');
    await until(txt('已入库 42 个线程'));
    assert.equal((await nativeReads()).filter(x => x === 'desktop_get_settings').length, 1,
      'fresh native settings are shared by General and Sync');
    await evaluate('releaseStorageStats()');
    assert.equal(await evaluate(txt('Fixture storage')), false, 'late storage completion must not replace Sync');
    await click('数据与存储');
    await until(txt('Fixture storage'));
    assert.equal((await nativeReads()).filter(x => x === 'desktop_storage_stats').length, 1,
      'reopening Storage renders cached completed statistics without another disk walk');
    await click('关于');
    await until(txt('Windows fixture'));
    assert.equal((await nativeReads()).filter(x => x === 'desktop_about_info').length, 1);
    const generalSwitch = "document.querySelector('section[aria-labelledby=desktop-general] [role=switch]')";
    const syncMode = "document.querySelector('[role=combobox][aria-label=同步模式]')";
    const syncHistory = "document.querySelector('[role=combobox][aria-label=历史同步范围]')";
    const backup = "[...document.querySelectorAll('button')].find(e => e.textContent.trim() === '备份数据库')";
    await click('常规');
    await until(`${generalSwitch} && !${generalSwitch}.disabled`);
    await evaluate(`${generalSwitch}.click()`);
    await until('typeof releaseDesktopSave === "function"');
    await click('本地同步');
    await until(`${syncMode}?.disabled === true && ${syncHistory}?.disabled === true`);
    await click('数据与存储');
    await until(`${backup} && !${backup}.disabled`);
    await evaluate(`${backup}.click()`);
    await until('typeof releaseDesktopBackup === "function"');
    await until(`${backup}?.disabled === true`);
    await click('常规');
    await evaluate('releaseDesktopSave()');
    await until(`${generalSwitch}?.getAttribute('aria-checked') === 'true' && !${generalSwitch}.disabled`);
    await click('本地同步');
    await until(`${syncMode} && !${syncMode}.disabled && ${syncHistory} && !${syncHistory}.disabled`);
    // Tauri commands may finish after the renderer's account/server context has changed.
    await evaluate(`localStorage.setItem('getrich.desktop.activeServer', 'https://another-fixture.test'); releaseDesktopBackup()`);
    await click('数据与存储');
    await until(`${backup} && !${backup}.disabled`);
    assert.equal(await evaluate(txt('fixture-old-account-backup.db')), false, 'obsolete backup must not notify the current scope');
    console.info('passed independent settings assets, sidebar during slow load, fresh section cache/history, narrow directory, and native request isolation');
  }
  }
} finally {
  try { await browser?.close(); } finally { embeddedPreview?.close(); }
}
