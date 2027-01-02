import { startIsolatedChromium } from './isolated-chromium.mjs';
import { navigateDocument } from './document-ready.mjs';
import { assertCenteredContent, assertContextPanelHeader } from './workspace-content-layout.mjs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const PORT = Number(process.env.CHAT_TEST_PORT ?? 4191);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const screenshotDir = process.env.CHAT_SCREENSHOT_DIR || '';

const nativeHttp = process.argv[2] === '--native-http';
const vite = nativeHttp ? null : spawn(
  process.execPath,
  [fileURLToPath(new URL('../../node_modules/vite/bin/vite.js', import.meta.url)), '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'],
  {
    cwd: fileURLToPath(new URL('../../app/frontend/', import.meta.url)),
    env: { ...process.env, GETRICH_PRODUCTION_BUILD: '1', FACAI_ACCOUNT_API_BUILD: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);

let viteReady = nativeHttp;
for (let i = 0; !viteReady && i < 60; i++) {
  try {
    const res = await fetch(`${BASE_URL}/`);
    if (res.ok) {
      viteReady = true;
      break;
    }
  } catch {
    await wait(200);
  }
}
if (!viteReady) {
  vite.kill('SIGKILL');
  throw new Error('Vite dev server failed to start on ' + BASE_URL);
}


let browser;
audit: try {
  browser = await startIsolatedChromium({ prefix: 'getrich-chat-p2-' });
  const ws = browser.socket;
  let id = 0;
  const listeners = new Set();
  ws.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data);
    for (const fn of listeners) fn(msg);
  });
  const call = (method, params = {}) =>
    new Promise((ok, fail) => {
      const seq = ++id;
      const read = (msg) => {
        if (msg.id !== seq) return;
        listeners.delete(read);
        if (msg.error) fail(msg.error);
        else ok(msg.result);
      };
      listeners.add(read);
      ws.send(JSON.stringify({ id: seq, method, params }));
    });
  const evaluate = async (expression) => {
    const r = await call('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) {
      throw Error(r.exceptionDetails.exception?.description ?? 'Browser evaluation failed');
    }
    return r.result.value;
  };

  if (nativeHttp) {
    // The website_chat_http_fixture starts this branch with a fresh loopback server.
    // Run the built client before installing any of the API fixtures below.
    const [, , , origin, target] = process.argv;
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d{4,5}$/);
    assert.match(target, /^[a-f0-9-]{36}:[a-f0-9-]{36}$/);
    const row = `[data-chat-row-key="${target}"]`;
    const until = async expression => {
      for (let i = 0; i < 160; i++) {
        if (await evaluate(`Boolean(${expression})`)) return;
        await wait(60);
      }
      throw Error('Missing from the live fixture: ' + expression + ' ' + await evaluate('document.body.innerText.slice(0, 350)'));
    };
    await call('Page.enable');
    await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 740, deviceScaleFactor: 1, mobile: false });
    await navigateDocument(call, evaluate, origin + '/sign-in');
    assert.equal(await evaluate('location.origin'), origin);
    const email = 'admin@getrich.example';
    assert.equal(await evaluate(`fetch('/api/account/login', {
      method:'POST', headers:{'content-type':'application/json'},
      body: JSON.stringify({ email:'${email}', password:'correct-horse-battery' })
    }).then(r=>r.status)`), 200);
    await evaluate(`localStorage.setItem('fcj-account-profile:${email}', JSON.stringify({dataSource:'live'}))`);
    const open = () => navigateDocument(call, evaluate, origin + '/app/chat');
    await open();
    await until(`document.querySelector('${row}')?.innerText.includes('from B')`);
    await evaluate("document.querySelector('[aria-label=双列]').click()");
    await until("document.querySelector('[data-chat-layout=double]')");
    await evaluate(`document.querySelector('${row}').click()`);
    await until("document.querySelector('.cx-thread')?.innerText.includes('from B')");
    await evaluate("document.querySelector('[aria-label=标记星标]').click()");
    await until("document.querySelector('[aria-label=取消星标]')");
    await evaluate("document.querySelector('textarea[aria-label=输入回复]').focus()");
    await call('Input.insertText', { text: 'Browser reply to B' });
    await until("document.querySelector('button[aria-label=发送回复]')?.disabled === false");
    await evaluate("document.querySelector('button[aria-label=发送回复]').click()");
    await until("document.querySelector('.cx-thread')?.innerText.includes('Browser reply to B')");
    await open();
    await until(`document.querySelector('${row} [aria-label=已星标]')`);
    await evaluate(`document.querySelector('${row}').click()`);
    await until("document.querySelector('.cx-thread')?.innerText.includes('Browser reply to B')");
    assert.ok(await evaluate("!document.querySelector('.cx-thread').innerText.includes('hello from A')"));
    console.log('Built chat → Axum → PostgreSQL: live list, star, reply and reload passed.');
    break audit;
  }

  const inboxPageRequests = [];
  const partialProviderAudit = process.argv.includes('--partial-provider');
  const gapAudit = process.argv.includes('--non-overlap');
  const draftIdentityAudit = process.argv.includes('--draft-identity');
  const interactionAudit = process.argv.includes('--chat-interactions');
  const mediaAudit = process.argv.includes('--chat-media');
  const downloadQueries = [];
  const releaseOldDownload = Promise.withResolvers();
  let pendingDownload;
  let imageWithdrawn = false;
  let denyNote = false;
  let historyUnverified = false;
  const uploads = [];
  let failFirstUpload = true;
  let videoBytes;
  const silence = Buffer.alloc(844);
  silence.write('RIFF');
  silence.writeUInt32LE(silence.length - 8, 4);
  silence.write('WAVEfmt ', 8);
  silence.writeUInt32LE(16, 16);
  silence.writeUInt16LE(1, 20);
  silence.writeUInt16LE(1, 22);
  silence.writeUInt32LE(8000, 24);
  silence.writeUInt32LE(16000, 28);
  silence.writeUInt16LE(2, 32);
  silence.writeUInt16LE(16, 34);
  silence.write('data', 36);
  silence.writeUInt32LE(800, 40);
  const mediaFiles = [
    ['photo.png', 'image/png'], ['note.txt', 'text/plain'], ['voice.wav', 'audio/wav'], ['clip.mp4', 'video/mp4'],
  ].map(([filename, mediaType], index) => ({ filename, mediaType, id: '77777777-7777-4777-8777-77777777777' + index }));
  const pendingInstagramAudit = process.argv.includes('--pending-instagram');
  const instagramRecoveryAudit = process.argv.includes('--instagram-recovery');
  const instagramHistoryAudit = process.argv.includes('--instagram-history') || instagramRecoveryAudit;
  let instagramHead = 0;
  let holdInstagramHead = false;
  const releaseInstagramHead = Promise.withResolvers();
  const profileAudit = process.argv.includes('--chat-profiles') || pendingInstagramAudit;
  const profileBatches = [];
  let profileGrid = false;
  let resetInstagramProfile = false;
  const releaseProfiles = Promise.withResolvers();
  const fixturePhoto = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const syncAudit = process.argv.includes('--chat-sync');
  const wechatAudit = process.argv.includes('--wechat-chat');
  let changeRevision = 0;
  const olderWebsiteId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const olderCloudId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const cloudConnectionId = '99999999-9999-4999-8999-999999999991';
  let cloudRead = false;
  let releaseCloudReceipt;
  let cloudPreview = false;
  const cloudTime = Math.trunc(Date.now() / 1000) * 1000 - 60_000;
  const cloudReply = '可以，确认样品后再安排生产。寄出后我会把快递单号发给您。';
  const contactScopes = [];
  const layoutAudit = process.argv.includes('--chat-layout');
  const stars = new Set();
  let failNextStar = false;
  const providerLabelsAudit = process.argv.includes('--provider-labels') || instagramHistoryAudit || profileAudit || syncAudit || mediaAudit || interactionAudit || wechatAudit || layoutAudit;
  const legacyCapabilitiesAudit = process.argv.includes('--legacy-capabilities');
  const providerUnavailableAudit = process.argv.includes('--provider-unavailable');
  const providerAudit = process.argv.includes('--provider-connections') || partialProviderAudit || gapAudit ||
    draftIdentityAudit || providerLabelsAudit || legacyCapabilitiesAudit || providerUnavailableAudit;
  let partialBlank = true;
  let gapStage = 'initial';
  const unifiedRequests = [];
  const receipts = () => unifiedRequests.filter((r) => r.path.endsWith('/mark-read')).map((r) => r.body.connectionId);
  const responses = [
    ['11111111-1111-4111-8111-111111111111', 'zernio', 'instagram', providerLabelsAudit ? 'Studio Business' : 'Zernio Studio'],
    ['22222222-2222-4222-8222-222222222222', 'meta', 'instagram', providerLabelsAudit ? 'Studio Business' : 'Meta Studio'],
    ['33333333-3333-4333-8333-333333333333', 'native_website', 'website', 'Website Studio'],
    ['44444444-4444-4444-8444-444444444444', 'meta', 'facebook', 'Read-only Meta'],
    ['55555555-5555-4555-8555-555555555555', 'meta', 'facebook', 'Disabled Meta'],
    ...(wechatAudit ? [['77777777-7777-4777-8777-777777777777', 'wechat_ilink', 'wechat', '微信测试账号']] : []),
    ...(syncAudit ? [[cloudConnectionId, 'meta', 'whatsapp', '+1 202 555 0146']] : []),
  ];
  if (layoutAudit) {
    responses[0][3] = '@mori.print';
    // Native Meta stores username without the @ that Zernio already supplies.
    responses[1][3] = 'mori.pack';
    responses[2][3] = 'shop.mori.example';
    responses[3][3] = 'Mori Print Studio';
    responses.push(['88888888-8888-4888-8888-888888888888', 'zernio', 'whatsapp', '+1 202 555 0146']);
  }
  const layoutRows = [
    ['林悦', '封面想改用哑光纸，能否先寄两份样品？'],
    ['Sophie Martin', 'Could we add gold foil to the logo?'],
    ['王辰', '收到，下午把手提袋的尺寸发给你。'],
    ['陈舟', '这个颜色可以，按上次的数量下单。'],
    [],
    ['Kevin Lee', 'Can you share the tracking number?'],
    ['许知夏', '想确认一下卡片的圆角半径。'],
    [],
    ['Amelia Cooper', 'What’s the lead time for 500 boxes?'],
    [],
    [],
    ['何雨桐', '两款都用压纹纸，麻烦重新报价。'],
  ];
  const layoutRow = (connection, archived) => {
    const index = responses.findIndex(([id]) => id === connection.connectionId) + (archived ? responses.length : 0);
    const [participantName, lastMessagePreview] = layoutRows[index];
    return { participantName, lastMessagePreview, updatedAt: new Date(Date.now() - index * 1800000).toISOString() };
  };
  let nativeRevision = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  let nativeDisabled = false;
  let nativeRead = false;
  let remoteIntent;
  let resolvedIntent;
  const intentResolutions = [];
  let metaRevision = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  let metaAuthGeneration = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const connectionFixture = () => responses.map(([connectionId, provider, channel, displayName], index) => ({
    connectionId, provider, channel, displayName,
    ...(syncAudit ? { changeRevision: index === 0 ? Math.min(changeRevision, 2) :
      connectionId === cloudConnectionId ? Math.max(0, changeRevision - 2) : Number(index === 2 && changeRevision > 2) } : {}),
    ...(instagramRecoveryAudit ? { changeRevision: index === 1 ? changeRevision : 0 } : {}),
    accountSubject: null, workspaceId: '99999999-9999-4999-8999-999999999999',
    providerAccountId: 'same-account', providerIntegrationRef: provider === 'wechat_ilink' ? 'wechat-bot' : provider,
    nativeAccountRef: index === 0 || index === 1 ? 'verified-same-business' : null,
    ...(connectionId === cloudConnectionId ? { nativeAccountRef: '80001', providerAccountId: '80001', providerIntegrationRef: 'meta-whatsapp' } : {}),
    avatarUrl: null, authGeneration: index === 1 ? metaAuthGeneration : 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', configurationRevision: index === 2 ? nativeRevision : index === 1 ? metaRevision : 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    enabled: index !== 4 && !(index === 2 && nativeDisabled) && !(providerUnavailableAudit && index === 1), authorizationState: 'authorized',
    connectionState: index === 4 || (index === 2 && nativeDisabled) || (providerUnavailableAudit && index === 1)
      ? 'disabled' : pendingInstagramAudit && index === 1 ? 'pending_verification' : 'connected',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    capabilities: {
      ...(profileAudit ? { participantProfile: provider === 'meta' } : {}),
      textReply: index !== 3, historyPagination: index !== 1 || instagramHistoryAudit,
      archiveConversation: false, editMessage: false, fileAttachments: false, imageAttachments: false,
      ...(interactionAudit ? { quoteReply: index !== 0, quickReplyLimit: 13, markSeen: index === 0 || index === 1 } : {}),
      ...(instagramHistoryAudit && index === 1 ? { quoteReply: true } : {}),
      ...(connectionId === cloudConnectionId ? { quoteReply: true, quickReplyLimit: 0, markSeen: true } : {}),
      ...(mediaAudit ? { imageAttachments: true, audioAttachments: true, videoAttachments: true,
        fileAttachments: channel !== 'instagram', attachmentMaxBytes: 10485760 } : {}),
      initiateConversation: false, internalNotes: false, presence: index === 2, readReceipts: false,
      replyWindowEnforced: provider === 'meta' || provider === 'wechat_ilink', unsendMessage: false,
      ...(!legacyCapabilitiesAudit ? {
        listArchived: provider !== 'meta' && provider !== 'wechat_ilink', manualSendReconciliation: provider !== 'native_website',
        internalMarkRead: provider === 'native_website',
        recentHistoryLimit: provider === 'meta' && channel === 'instagram' && !instagramHistoryAudit ? 20 : null,
        unreadCounts: provider !== 'wechat_ilink' && !(provider === 'meta' && channel === 'instagram'),
      } : {}),
    },
  })).filter(row => !cloudPreview || row.provider !== 'zernio');
  const deepLinkRetryAudit = process.argv.includes('--deep-link-retry');
  let failNextPage = deepLinkRetryAudit;
  const stalePaginationAudit = process.argv.includes('--stale-pagination');
  let stalePageRejected = false;
  let changeToken = '1:0';
  let statusReads = 0;
  const chatReplyRequests = [];
  let chatReplyFail = true;
  let sessionEmail = 'admin@example.com';
  const messageHistoryRequests = [];
  const bulk1000 = Array.from({ length: 1000 }, (_, i) => ({
    id: `conv-${i}`,
    accountId: 'acc-ig-1',
    channel: 'instagram',
    name: `Customer ${i}`,
    preview: `Latest message preview ${i}`,
    updatedAt: new Date(1700000000000 - i * 60_000).toISOString(),
    archived: false,
    unread: i < 2,
  }));

  await call('Page.enable');
  await call('Network.enable');
  // The inline WhatsApp SVG has an HTTPS license URL inside its comment.
  await call('Network.setBlockedURLs', { urlPatterns: [{ urlPattern: 'data:*', block: false }], urls: ['https://*/*'] });
  await call('Fetch.enable', { patterns: [{ urlPattern: `${BASE_URL}/api/*` }] });

  listeners.add(async (msg) => {
    if (msg.method !== 'Fetch.requestPaused') return;
    const { requestId, request } = msg.params;
    const url = new URL(request.url);
    const path = url.pathname;

    const reply = async (status, body) => {
      const json = JSON.stringify(body);
      await call('Fetch.fulfillRequest', {
        requestId,
        responseCode: status,
        responseHeaders: [
          { name: 'content-type', value: 'application/json' },
          { name: 'cache-control', value: 'no-store' },
        ],
        body: Buffer.from(json).toString('base64'),
      }).catch((error) => {
        // Precise event invalidation can cancel the intercepted request before
        // Chromium processes our synthetic response.
        if (!/Invalid (?:InterceptionId|requestId)|No resource with given identifier|Invalid state for continue intercepting/i.test(error?.message ?? '')) throw error;
      });
    };

    if (path === '/api/account/session') {
      return reply(200, { email: sessionEmail, isSuperAdmin: true });
    }
    if (path === '/api/account/integrations/lifecycle') {
      return reply(200, {
        providers: [
          { providerId: 'gmail', enabled: false, configured: false, health: 'disabled', connectedAccounts: 0 },
          { providerId: 'zernio', enabled: true, configured: true, health: 'healthy', connectedAccounts: 1 },
          { providerId: 'frankfurter', enabled: true, configured: true, health: 'healthy', connectedAccounts: 0 },
        ],
      });
    }
    if (path === '/api/account/chat/connections') return providerAudit
      ? reply(200, { connections: connectionFixture(), ...(!legacyCapabilitiesAudit ? { unavailableProviders: providerUnavailableAudit ? ['meta'] : [] } : {}) })
      : reply(404, { error: 'not_found' });
    if (path.endsWith('/crm/identities/resolve')) {
      const { identities } = JSON.parse(request.postData);
      profileBatches.push(identities);
      const matches = profileAudit ? identities.flatMap((key, index) =>
        key.identityScope === 'zernio:' + responses[0][0] && key.externalValue === 'shared-person'
          ? [{ index, contactId: 'crm-fixture', name: 'Linked visitor' }] : []) : [];
      return reply(200, { matches });
    }
    if ((syncAudit || profileAudit || layoutAudit) && path.endsWith('/crm/identities/lookup')) {
      contactScopes.push([url.searchParams.get('identityScope'), url.searchParams.get('integrationAccountId')]);
      if (profileAudit && url.searchParams.get('integrationAccountId') === responses[0][0]) {
        return reply(200, { exactContactId: 'crm-fixture', matches: [], hasConflict: false });
      }
      return reply(200, { matches: [], hasConflict: false });
    }
    if ((syncAudit || instagramRecoveryAudit) && path.endsWith('/chat/connections/changes')) {
      const { cursor } = JSON.parse(request.postData);
      if (cursor === String(changeRevision)) await wait(200);
      return reply(200, { cursor: String(changeRevision) });
    }
    if (mediaAudit && path.startsWith('/api/account/chat/attachments/')) {
      const q = Object.fromEntries(url.searchParams);
      const connection = connectionFixture().find((row) => row.connectionId === q.connectionId);
      assert.equal(connection?.authGeneration, q.authGeneration);
      assert.equal(connection?.configurationRevision, q.configurationRevision);
      if (path.endsWith('/upload')) {
        assert.equal(q.externalThreadKey, 'same-thread');
        assert.equal(new Headers(request.headers).get('content-type'), 'application/octet-stream');
        if (failFirstUpload) {
          failFirstUpload = false;
          return reply(503, { error: 'storage_unavailable' });
        }
        uploads.push(q);
        return reply(201, { ...mediaFiles.find((row) => row.filename === q.filename), byteSize: 7 });
      }
      const media = mediaFiles.find((row) => row.id === q.id);
      downloadQueries.push(q);
      if (denyNote && media.filename === 'note.txt') return reply(403, { error: 'inbox_conversation_unavailable' });
      if (imageWithdrawn && media.filename === 'photo.png') return reply(404, { error: 'inbox_conversation_unavailable' });
      const hold = q.connectionId === responses[1][0] && media.filename === 'note.txt' && !pendingDownload;
      if (hold) {
        pendingDownload = Promise.withResolvers();
        await releaseOldDownload.promise;
      }
      const binary = media.mediaType === 'image/png'
        ? 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAwUBAScY42YAAAAASUVORK5CYII='
        : media.mediaType === 'audio/wav' ? silence.toString('base64')
        : media.mediaType === 'video/mp4' ? videoBytes
        : Buffer.from('fixture note body').toString('base64');
      return call('Fetch.fulfillRequest', { requestId, responseCode: 200, body: binary,
        responseHeaders: [{ name: 'content-type', value: 'application/octet-stream' },
          { name: 'x-chat-media-type', value: media.mediaType }] }).catch(error => {
          if (!hold || !/Invalid (?:InterceptionId|requestId)|No resource with given identifier|Invalid state for continue intercepting/i.test(error?.message ?? '')) throw error;
        }).finally(() => { if (hold) pendingDownload.resolve(); });
    }
    if (providerAudit && path.startsWith('/api/account/chat/connections/')) {
      const body = request.postData ? JSON.parse(request.postData) : {};
      unifiedRequests.push({ path, body });
      const connection = connectionFixture().find((c) => c.connectionId === body.connectionId);
      if (!connection?.enabled) return reply(409, { error: 'integration_disabled' });
      if (body.authGeneration !== connection.authGeneration || body.configurationRevision !== connection.configurationRevision) {
        return reply(409, { error: 'stale_connection_revision' });
      }
      if (layoutAudit && path.endsWith('/star')) {
        if (failNextStar) {
          failNextStar = false;
          return reply(503, { error: 'storage_unavailable' });
        }
        const key = body.connectionId + ':' + body.externalThreadKey;
        if (body.starred) stars.add(key);
        else stars.delete(key);
        return reply(200, { starred: body.starred });
      }
      if (path.endsWith('/participant') && profileAudit) {
        if (connection.channel === 'facebook') return reply(403, { error: 'permission_missing' });
        if (resetInstagramProfile) return reply(200, { externalId: 'shared-person', displayName: 'New visitor' });
        if (profileGrid) {
          await releaseProfiles.promise;
          const peer = body.externalThreadKey;
          if (peer === 'peer-39') return reply(403, { error: 'permission_missing' });
          return reply(200, { externalId: peer, displayName: 'Name ' + peer, avatarUrl: fixturePhoto });
        }
        return reply(200, { externalId: 'shared-person', displayName: 'Meta visitor', username: 'scoped_handle', avatarUrl: fixturePhoto });
      }
      if (path.endsWith('/conversations')) {
        if (profileGrid && connection.connectionId === responses[1][0]) {
          const items = Array.from({ length: 40 }, (_, i) => ({
            connectionId: connection.connectionId, provider: 'meta', channel: 'instagram',
            externalAccountId: connection.providerAccountId, externalThreadKey: 'peer-' + i,
            participantId: 'peer-' + i, participantUsername: 'customer_' + i,
            participantName: null, participantAvatar: null, archived: false, unreadCount: 0,
            updatedAt: new Date(Date.UTC(2026, 6, 1) - i * 60000).toISOString(),
          }));
          return reply(200, { items, hasMore: false, nextCursor: null });
        }
        if (partialProviderAudit) {
          if (connection.provider === 'meta' && !body.archived) return reply(503, { error: 'provider_unavailable' });
          if (partialBlank) return reply(200, { items: [], hasMore: false, nextCursor: null });
        }
        if (gapAudit) {
          if (connection.provider !== 'native_website' || body.archived) return reply(200, { items: [], hasMore: false, nextCursor: null });
          const page = gapStage === 'initial'
            ? body.cursor ? ['base-1', null] : ['base-2', 'old-tail']
            : body.cursor === 'bridge-tail' ? ['base-2', null]
              : body.cursor === 'new-tail' ? ['new-1', 'bridge-tail']
                : body.cursor === 'old-tail' ? ['WRONG-old-tail', null] : ['new-2', 'new-tail'];
          return reply(200, { items: [{
            connectionId: connection.connectionId, provider: connection.provider, channel: connection.channel,
            externalAccountId: connection.providerAccountId, externalThreadKey: page[0],
            archived: false, participantName: page[0], lastMessagePreview: 'preview',
            unreadCount: 0, updatedAt: page[0] === 'new-2' ? '2026-03-04T00:00:00Z'
              : page[0] === 'new-1' ? '2026-03-03T00:00:00Z' : page[0] === 'base-2' ? '2026-03-02T00:00:00Z' : '2026-03-01T00:00:00Z',
          }], hasMore: Boolean(page[1]), nextCursor: page[1] });
        }
        assert.ok(!body.cursor || body.cursor === connection.connectionId + '-tail', 'each source keeps its own cursor');
        const cloud = connection.connectionId === cloudConnectionId;
        const externalThreadKey = cloud ? (body.cursor ? 'US.12345' : '12025550198') :
          body.cursor ? 'old-thread' : body.archived ? 'archived-thread' : 'same-thread';
        return reply(200, { items: [{
          connectionId: connection.connectionId, provider: connection.provider, channel: connection.channel,
          externalAccountId: connection.providerAccountId, externalThreadKey,
          ...(layoutAudit ? { starred: stars.has(connection.connectionId + ':' + externalThreadKey) } : {}),
          ...(syncAudit && body.cursor && connection.provider === 'native_website' ? { conversationId: olderWebsiteId } : {}),
          ...(cloud && body.cursor ? { conversationId: olderCloudId } : {}),
          archived: Boolean(body.archived), participantName: connection.displayName + ' ' + externalThreadKey,
          lastMessagePreview: 'preview ' + connection.displayName,
          unreadCount: body.archived || (cloud && cloudRead && !body.cursor) || (connection.provider === 'native_website' && nativeRead) ||
            (interactionAudit && !connection.capabilities.unreadCounts) ? 0 :
            syncAudit && connection.provider === 'zernio' ? 5 + changeRevision : 1,
          ...(profileAudit ? { participantId: 'shared-person',
            participantAvatar: connection.provider === 'zernio' ? 'data:image/png;base64,AA==' : null } : {}),
          ...(syncAudit ? { participantUsername: connection.provider + '-fixture-' + connection.changeRevision,
            participantId: cloud ? externalThreadKey : 'shared-person', unreadCountKnown: cloud || connection.provider !== 'meta' } : {}),
          ...(cloud ? { participantName: body.cursor ? 'Sophie Martin' : '林悦',
            participantUsername: body.cursor ? externalThreadKey : '+1 202 555 0198',
            lastMessagePreview: body.cursor ? 'Could we add gold foil to the logo?' : cloudReply } : {}),
          presence: connection.provider === 'native_website' ? 'online' : null,
          updatedAt: cloud ? new Date(cloudTime - (body.cursor ? 3600000 : 0)).toISOString()
            : body.cursor ? '2025-01-01T00:00:00Z' : '2026-01-01T00:00:00Z',
          ...(layoutAudit ? layoutRow(connection, body.archived) : {}),
        }], hasMore: !body.archived && !body.cursor,
        ...(body.trackedUnread?.includes(olderWebsiteId) ? { unreadCounts: { [olderWebsiteId]: 0 } } : {}),
        ...(cloud && body.trackedUnread?.includes(olderCloudId) ? { unreadCounts: { [olderCloudId]: 0 } } : {}),
        nextCursor: !body.archived && !body.cursor ? connection.connectionId + '-tail' : null });
      }
      if (path.endsWith('/messages') && layoutAudit) {
        const latest = layoutRow(connection, body.externalThreadKey === 'archived-thread');
        const dialogue = connection.connectionId === responses[0][0]
          ? ['你好，春季画册的文件已经发到邮箱了，麻烦帮我看一下。', '收到了，装订线没问题。内页还用 150 克铜版纸吗？',
             '对，内页不变。封面想要柔和一点的效果。', '可以试试哑粉纸，反光会少一些。', latest.lastMessagePreview]
          : [latest.lastMessagePreview];
        return reply(200, { items: dialogue.map((text, i) => ({
          connectionId: connection.connectionId, channel: connection.channel, provider: connection.provider,
          externalThreadKey: body.externalThreadKey, externalMessageId: 'msg-' + i,
          text, attachments: [], deliveryStatus: 'delivered', direction: i % 2 ? 'outbound' : 'inbound',
          visibility: 'public', sentAt: new Date(Date.parse(latest.updatedAt) - (dialogue.length - i - 1) * 60000).toISOString(),
        })), hasMore: false, nextCursor: null });
      }
      if (path.endsWith('/messages') && gapAudit) {
        const page = gapStage === 'initial' ? body.cursor ? ['msg1', null] : ['msg2', 'old-msg']
          : body.cursor === 'bridge-msg' ? ['msg1', null] : body.cursor === 'new-msg' ? ['msg3', 'bridge-msg']
            : body.cursor === 'old-msg' ? ['WRONG-msg', null] : ['msg4', 'new-msg'];
        return reply(200, { items: [{
          connectionId: connection.connectionId, provider: connection.provider, channel: connection.channel,
          externalThreadKey: body.externalThreadKey, externalMessageId: page[0], text: page[0],
          sentAt: '2026-03-0' + (page[0].at(-1) || '1') + 'T00:00:00Z',
          attachments: [], deliveryStatus: 'delivered', direction: 'inbound', visibility: 'public',
        }], hasMore: Boolean(page[1]), nextCursor: page[1] });
      }
      if (interactionAudit && path.endsWith('/messages')) {
        const common = { connectionId: connection.connectionId, provider: connection.provider, channel: connection.channel,
          externalThreadKey: body.externalThreadKey, attachments: [], visibility: 'public', canQuote: connection.capabilities.quoteReply };
        return reply(200, { items: [
          { ...common, externalMessageId: 'prompt', direction: 'outbound', text: '需要帮助吗', deliveryStatus: 'read',
            sentAt: '2026-01-01T00:00:00Z', echo: true, interaction: { quickReplies: [{ title: '需要', payload: 'yes' }] } },
          { ...common, externalMessageId: 'selection', direction: 'inbound', text: '需要', deliveryStatus: 'delivered',
            sentAt: '2026-01-01T00:00:01Z', interaction: { replyToExternalMessageId: 'prompt', quickReplyPayload: 'yes' } },
        ], hasMore: false, nextCursor: null,
        replyWindow: connection.provider === 'meta' && chatReplyRequests.length ? { state: 'closed' }
          : { state: 'open', expiresAtMs: Date.now() + 60000 } });
      }
      if (syncAudit && connection.connectionId === cloudConnectionId && path.endsWith('/messages')) {
        // Cloud timestamps are whole seconds. Local UUID pagination, never
        // the opaque remote wamid, sets the order within the same second.
        const pairs = [
          ['wamid.first', '1', '你好，想问一下名片订单的打样进度。', -600, false],
          ['wamid.reply', '2', '您好，样品已经做好了。您上次选的是哑光纸，对吗？', -540, true],
          ['wamid.z', '4', '对，哑光纸。', -60, false],
          ['wamid.a', '5', '能先寄两份样品吗？', -60, false],
          ['wamid.out', '6', cloudReply, 0, true],
        ];
        if (changeRevision > 3) pairs.splice(2, 0, ['wamid.delayed', '3', '订单号是 GR-1024。', -120, false]);
        if (changeRevision > 4 && !cloudPreview) pairs.splice(3, 0, ['wamid.older', '7', '订单还有一张小卡。', -90, false]);
        return reply(200, { items: pairs.map(([mid, digit, text, offset, outgoing]) => ({
          connectionId: connection.connectionId, provider: connection.provider, channel: connection.channel,
          externalThreadKey: body.externalThreadKey, externalMessageId: mid, text,
          messageId: '77777777-7777-4777-8777-77777777777' + digit, direction: outgoing ? 'outbound' : 'inbound', visibility: 'public',
          sentAt: new Date(cloudTime + offset * 1000).toISOString(), attachments: [],
          deliveryStatus: outgoing ? offset ? 'read' : 'delivered' : 'sent',
        })), hasMore: false, nextCursor: null, replyWindow: { state: 'open', expiresAtMs: cloudTime + 86340000 } });
      }
      if (path.endsWith('/messages') && (process.argv.includes('--provider-labels') || instagramHistoryAudit) &&
          connection.provider === 'meta' && connection.channel === 'instagram') {
        if (instagramRecoveryAudit && body.cursor && !instagramHead) {
          return reply(403, { error: 'chat_permission_denied' });
        }
        // Overlapping pages include a retraction alongside an older copy of a live message.
        if (body.cursor === 'older-7') instagramHead = 4; // Another withdrawal races the continuation.
        const [start, count, nextCursor] = !instagramHistoryAudit ? [0, 20, null]
          : body.cursor === 'older-4' ? [2, 4, 'older-2']
          : body.cursor === 'older-2' ? [0, 2, null]
          : body.cursor === 'older-7' ? [2, 5, null]
          : body.cursor === 'older-8' ? [2, 6, null]
          : [4 + instagramHead, 20, 'older-' + (4 + instagramHead)];
        const items = Array.from({ length: count }, (_, offset) => start + offset).map(index => ({
          connectionId: connection.connectionId, channel: connection.channel, provider: connection.provider,
          externalThreadKey: body.externalThreadKey, externalMessageId: 'ig-history-' + index,
          messageId: null, text: body.cursor === 'older-4' && index === 5 ? 'Stale duplicate' : 'Instagram history ' + index,
          attachments: [], deliveryStatus: 'delivered',
          ...((body.cursor && index === 4) || (instagramHead !== 0 && instagramHead !== 2 && index === 10)
            ? { deleted: true, echo: true, canQuote: true } : {}),
          direction: instagramHead === 2 && index === 10 ? 'outbound' : 'inbound',
          visibility: 'public', sentAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
        }));
        const snapshot = { items, hasMore: Boolean(nextCursor), nextCursor,
          ...(instagramHistoryAudit ? { historyEpoch: String(Math.max(0, instagramHead - 2)) } : {}) };
        if (holdInstagramHead && !body.cursor) {
          holdInstagramHead = false;
          await releaseInstagramHead.promise;
        }
        return reply(200, snapshot);
      }
      if (historyUnverified && path.endsWith('/messages')) return reply(409, { error: 'chat_connection_unverified' });
      if (path.endsWith('/messages')) return reply(200, { items: [{
        connectionId: connection.connectionId, channel: connection.channel, provider: connection.provider,
        externalThreadKey: body.externalThreadKey, externalMessageId: 'same-message',
        messageId: connection.provider === 'native_website' ? '66666666-6666-4666-8666-666666666666' : null,
        text: 'History from ' + connection.displayName + (syncAudit ? ' v' + connection.changeRevision : ''),
        attachments: mediaAudit && connection.channel === 'website' ? mediaFiles :
          mediaAudit && connection.connectionId === responses[1][0] ? [mediaFiles[0], {
            ...mediaFiles[1], filename: pendingDownload ? 'renewed.txt' : 'note.txt',
          }] : [],
        deliveryStatus: syncAudit && connection.changeRevision === 1 ? 'read' : 'delivered',
        direction: syncAudit ? 'outbound' : 'inbound', visibility: 'public', sentAt: '2026-01-01T00:00:00Z',
      }], hasMore: false, nextCursor: null });
      if (path.endsWith('/mark-read')) {
        if (syncAudit && connection.connectionId === cloudConnectionId) {
          if (body.seenMessageId !== 'wamid.a') return reply(409, { error: 'chat_read_cursor_changed' });
          // Another older inbound commits after the acknowledgement but before
          // its HTTP response. No list refresh ever sees an intermediate zero.
          if (changeRevision === 4) await new Promise(resolve => { releaseCloudReceipt = resolve; });
          else cloudRead = true;
          return reply(200, { receiptSent: true });
        }
        if (interactionAudit) {
          assert.equal(body.connectionId, receipts().length === 1 ? responses[0][0] : responses[1][0]);
          assert.equal(body.seenMessageId, 'selection');
          return reply(200, { receiptSent: true });
        }
        assert.equal(body.connectionId, responses[2][0]);
        assert.equal(body.seenMessageId, '66666666-6666-4666-8666-666666666666');
        nativeRead = true;
        return reply(200, { unreadCount: 0 });
      }
      if (path.endsWith('/send-intent/resolve')) {
        assert.equal(body.requestId, remoteIntent?.requestId);
        assert.equal(body.text, remoteIntent?.text);
        intentResolutions.push(body);
        resolvedIntent = { requestId: body.requestId, resolution: body.resolution };
        remoteIntent = null;
        return reply(200, { resolved: true });
      }
      if (path.endsWith('/send-intent')) {
        const intent = remoteIntent?.text === body.text ? remoteIntent : null;
        const exact = resolvedIntent?.requestId === body.requestId ? resolvedIntent : null;
        return reply(200, {
          intent: intent ? { requestId: intent.requestId, authGeneration: intent.authGeneration,
            createdAt: '2026-01-01T00:00:00Z', status: 'uncertain', canResolve: true } : null,
          exactStatus: exact ? 'resolved' : null, exactResolution: exact?.resolution ?? null,
        });
      }
      if (path.endsWith('/send')) {
        chatReplyRequests.push(body);
        if (connection.provider === 'wechat_ilink') return reply(422, { error: 'inbox_reply_window_closed' });
        return chatReplyFail
          ? reply(502, { error: 'inbox_reply_unconfirmed' })
          : reply(200, { externalThreadKey: body.externalThreadKey, externalMessageId: 'reply', deliveryStatus: 'accepted' });
      }
    }
    if (path === '/api/account/chat/inbox/page') {
      const body = request.postData ? JSON.parse(request.postData) : {};
      inboxPageRequests.push(body);
      if (body.cursor === 'page-2' || body.cursor === 'page-2-fresh') {
        if (stalePaginationAudit && body.cursor === 'page-2') {
          stalePageRejected = true;
          return reply(409, { error: 'inbox_page_changed' });
        }
        if (failNextPage) return reply(503, { error: 'inbox_access_unavailable' });
        return reply(200, {
          accounts: [{ id: 'acc-ig-1', channel: 'instagram', label: '@studio.ig' }],
          conversations: [
            {
              id: 'conv-1000',
              accountId: 'acc-ig-1',
              channel: 'instagram',
              name: 'Customer 1000',
              preview: 'Page 2 conversation',
              updatedAt: new Date(1699000000000).toISOString(),
              archived: false,
              unread: false,
            },
          ],
          failedAccountIds: [],
          truncated: false,
          webhookChangeToken: changeToken,
        });
      }
      return reply(200, {
        accounts: [{ id: 'acc-ig-1', channel: 'instagram', label: '@studio.ig' }],
        conversations: bulk1000,
        failedAccountIds: [],
        truncated: true,
        webhookChangeToken: changeToken,
        nextCursor: stalePageRejected ? 'page-2-fresh' : 'page-2',
      });
    }
    if (path === '/api/account/chat/inbox/messages') {
      const body = request.postData ? JSON.parse(request.postData) : {};
      messageHistoryRequests.push(body);
      if (body.conversationId === 'conv-1') {
        const page = body.cursor === 'older' ? [0, 19] : changeToken === '1:0' ? [18, 138] : [19, 139];
        return reply(200, {
          messages: Array.from({ length: page[1] - page[0] }, (_, index) => {
            const id = page[0] + index;
            return {
              id: `long-${id}`,
              text: id === 18 && body.cursor ? 'old duplicate' : `History fixture ${id}`,
              sentAt: new Date(1700000000000 + id * 1_500).toISOString(),
              outgoing: id % 2 === 0,
            };
          }),
          nextCursor: body.cursor ? null : 'older',
        });
      }
      return reply(200, {
        messages: [
          {
            id: 'msg-1',
            text: `Hello from ${body.conversationId}`,
            sentAt: new Date(1700000000000).toISOString(),
            outgoing: false,
          },
        ],
        nextCursor: null,
      });
    }
    if (path === '/api/account/chat/inbox/reply') {
      const body = request.postData ? JSON.parse(request.postData) : {};
      chatReplyRequests.push(body);
      return chatReplyFail
        ? reply(502, { error: 'inbox_reply_unconfirmed' })
        : reply(200, { conversationId: body.conversationId, messageId: 'synthetic-reply' });
    }
    if (path === '/api/account/mail-translation/preferences') {
      return reply(200, { enabled: false, mode: 'manual', provider: 'google', targetLanguage: 'zh-CN', aiProviderId: null, aiModelId: null });
    }
    if (path === '/api/account/chat/inbox/webhook-status') {
      statusReads += 1;
      return reply(200, { configured: true, changeToken });
    }
    return reply(200, {});
  });

  if (draftIdentityAudit || providerLabelsAudit || providerUnavailableAudit) {
    const until = async (condition) => {
      for (let i = 0; i < 150; i++) {
        if (await evaluate(`Boolean(document.body) && Boolean(${condition})`)) return;
        await wait(60);
      }
      throw Error('Not observed: ' + condition + ' ' + await evaluate('document.body?.innerText.slice(-900)'));
    };
    const meta = responses[1][0];
    await call('Page.navigate', { url: BASE_URL + (draftIdentityAudit
      ? '/app/chat?conversation=' + encodeURIComponent(meta + ':same-thread') : '/app/chat') });
    if (instagramHistoryAudit) {
      const row = `document.querySelector('[data-chat-row-key="${meta}:same-thread"]')`;
      const older = "[...document.querySelectorAll('.cx-thread button')].find(b=>b.textContent.trim()==='加载更早消息'&&!b.disabled)";
      const rows = "[...document.querySelectorAll('.cx-thread .cx-turn-row')]";
      const checkHistory = async (start, end, deleted) => {
        await until(`${rows}.at(-1)?.innerText.includes('Instagram history ${end}') && ${rows}.length >= ${end - start + 1}`);
        const actual = await evaluate(`${rows}.map(row=>row.innerText.match(/Instagram history [0-9]+|消息已删除/)?.[0])`);
        assert.deepEqual(actual, Array.from({ length: end - start + 1 }, (_, i) =>
          deleted.includes(i + start) ? '消息已删除' : 'Instagram history ' + (i + start)));
        assert.ok(!await evaluate(`${rows}.some(row=>row.innerText.includes('消息已删除') &&
          row.querySelector('[data-chat-echo], [aria-label=引用回复], [aria-label=翻译消息]'))`));
      };
      const refresh = async () => {
        instagramHead++;
        await evaluate(`import('/src/services/chat/cache.ts').then(m=>m.refreshChatConnection('${meta}','same-thread'))`);
      };
      await until(row);
      await evaluate(row + '.click()');
      await checkHistory(4, 23, []);
      assert.ok(!await evaluate("document.body.innerText.includes('最近 20 条消息')"));
      await until(older);
      await evaluate(older + '.click()');
      if (instagramRecoveryAudit) {
        await until("document.body.innerText.includes('渠道权限不足') && !document.body.innerText.includes('Instagram history 23')");
        // The next valid head is authoritative, even without rotating the connection.
        await refresh();
        await checkHistory(5, 24, [10]);
        await until(older);
        assert.ok(!await evaluate("document.body.innerText.includes('渠道权限不足')"));
        const unrelated = () => unifiedRequests.filter(({path, body}) =>
          body.connectionId !== meta && /\/(messages|conversations)$/.test(path)).length;
        const before = unrelated();
        // No notification, no directory revision change. The visible thread
        // was a cache hit only milliseconds ago when the outage began.
        await evaluate("window.dispatchEvent(new Event('offline'))");
        instagramHead++;
        await evaluate("window.dispatchEvent(new Event('online'))");
        await checkHistory(6, 25, [10]);
        await call('Emulation.setFocusEmulationEnabled', { enabled: true });
        await evaluate("window.dispatchEvent(new Event('blur'))");
        instagramHead++;
        await evaluate("window.dispatchEvent(new Event('focus'))");
        await checkHistory(7, 26, [10]);
        // No toast or sound is needed: a new revision from /changes must
        // refresh the open thread and only the matching list.
        instagramHead++;
        changeRevision++;
        await checkHistory(8, 27, [10]);
        // A read started before losing focus cannot prove catch-up.
        holdInstagramHead = true;
        await evaluate(`import('/src/services/chat/cache.ts').then(m=>m.refreshChatConnection('${meta}','same-thread'))`);
        for (let i = 0; i < 100 && holdInstagramHead; i++) await wait(30);
        assert.ok(!holdInstagramHead);
        await evaluate("window.dispatchEvent(new Event('blur'))");
        instagramHead++;
        await evaluate("window.dispatchEvent(new Event('focus'))");
        releaseInstagramHead.resolve();
        await checkHistory(9, 28, [10]);
        assert.equal(unrelated(), before, 'foreground catch-up must not poll unrelated accounts');
        console.log('Instagram recovers the active thread after a denied continuation, missed event, reconnect and desktop focus.');
        break audit;
      }
      await checkHistory(2, 23, [4]);
      await refresh();
      await checkHistory(2, 24, [4, 10]);
      await until(older);
      await evaluate(older + '.click()');
      await checkHistory(0, 24, [4, 10]);
      await refresh();
      await checkHistory(0, 25, [4, 10]);
      assert.ok(!await evaluate(older));
      // The server removed an older row absent from the refreshed head.
      await refresh();
      await checkHistory(7, 26, [10]);
      await until(older);
      await evaluate(older + '.click()');
      await checkHistory(8, 27, [10]);
      await until(older);
      await evaluate(older + '.click()');
      await checkHistory(2, 27, [4, 10]);
      assert.ok(!await evaluate(older));
      assert.deepEqual(unifiedRequests.filter(({ path, body }) => path.endsWith('/messages') && body.cursor)
        .map(({ body }) => body.cursor), ['older-4', 'older-2', 'older-7', 'older-8']);
      await evaluate("document.querySelector('[aria-label=返回会话列表]').click()");
      await until("!document.body.innerText.includes('Instagram history 27')");
      holdInstagramHead = true;
      await refresh();
      await evaluate(row + '.click()');
      for (let i = 0; i < 100 && holdInstagramHead; ++i) await wait(20);
      assert.equal(holdInstagramHead, false);
      assert.ok(!await evaluate("document.body.innerText.includes('Instagram history 27')"),
        'invalidated inactive history must not flash while its replacement is loading');
      releaseInstagramHead.resolve();
      await checkHistory(9, 28, [10]);
      console.log('Instagram stored history pages beyond 20, retains its cursor across refresh and preserves retractions.');
      break audit;
    }
    if (layoutAudit) {
      const resize = async (width, height) => {
        await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
        await wait(260);
      };
      const shot = async name => {
        if (!screenshotDir) return;
        const result = await call('Page.captureScreenshot', { format: 'png' });
        await writeFile(join(screenshotDir, 'chat-' + name + '.png'), Buffer.from(result.data, 'base64'));
      };
      const click = async selector => {
        const node = 'document.querySelector(' + JSON.stringify(selector) + ')';
        await until(node + '?.offsetWidth');
        await evaluate(node + '.click()');
      };
      const row = index => '[data-chat-row-key="' + responses[index][0] + ':same-thread"]';
      const checkGrid = async (inset, toolbarInset) => {
        const grid = await evaluate(`(() => {
          const shell = document.querySelector('.cx').getBoundingClientRect();
          const panes = [...document.querySelectorAll('.cx-nav, .cx-detail')].filter(p => p.offsetWidth);
          return panes.map(p => {
            const bounds = p.getBoundingClientRect();
            const style = getComputedStyle(p);
            const header = p.querySelector('header');
            const bar = header.getBoundingClientRect();
            const edges = node => {
              const r = node.getBoundingClientRect();
              return [r.left - bounds.left, bounds.right - r.right].map(Math.round);
            };
            const content = [...p.querySelectorAll('input[type=search], .workspace-nav, .cx-row, .cx-thread-viewport, .cx-bottom')];
            return {
              name: p.getAttribute('aria-label'),
              paneInset: [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft].map(parseFloat),
              bar: [Math.round(bar.top - shell.top), bar.height, ...edges(header)],
              padding: [header.firstElementChild.getBoundingClientRect().left - bar.left,
                bar.right - header.lastElementChild.getBoundingClientRect().right].map(Math.round),
              overflow: header.scrollWidth > header.clientWidth + 1,
              insets: [...new Set(content.filter(c => c.offsetWidth).flatMap(edges))],
              bottom: Math.round(shell.bottom - bounds.bottom),
            };
          });
        })()`);
        assert.ok(grid.length);
        for (const pane of grid) {
          assert.deepEqual(pane.bar, [0, 40, 0, 0], pane.name);
          assert.deepEqual(pane.paneInset, Array(4).fill(inset), pane.name);
          assert.deepEqual(pane.padding, [toolbarInset, toolbarInset], pane.name);
          assert.equal(pane.overflow, false, pane.name);
          assert.deepEqual(pane.insets, [inset], pane.name);
          assert.equal(pane.bottom, 0, pane.name);
        }
      };
      const atLatest = "((v) => v && v.scrollHeight - v.clientHeight - v.scrollTop <= 1)(document.querySelector('.cx-thread-viewport'))";
      await resize(1440, 810);
      await until("document.querySelectorAll('[data-chat-row-key]').length >= 6");
      await until("document.querySelectorAll('[data-slot=right-context-toolbar] button').length === 5");
      await until("document.querySelector('[aria-label=聊天账号筛选]')?.innerText.includes('+1 202 555 0146')");
      await until("document.querySelector('[aria-label=聊天账号筛选]')?.innerText.includes('@mori.print')");
      assert.ok(await evaluate("document.querySelector('[aria-label=聊天账号筛选]').innerText.includes('@mori.pack · Meta 官方')"));
      await until("Array.from(document.querySelectorAll('.cx-nav img')).every(image => image.naturalWidth > 0)");
      await checkGrid(14, 16);
      await shot('single');
      await click('button[aria-label=双列]');
      await until("document.querySelector('[data-chat-layout=double]')");
      assert.equal(unifiedRequests.filter(r => r.path.endsWith('/messages')).length, 0);
      await click(row(0));
      await until("document.querySelector('.cx-thread')?.innerText.includes('哑光纸')");
      await wait(230);
      await checkGrid(14, 16);
      await shot('double');
      const split = () => evaluate(`(() => {
        const r = s => document.querySelector(s).getBoundingClientRect();
        const left = r('#chat-list'), right = r('#chat-reader'), handle = r('[aria-label=调整联系人列表宽度]');
        return { left: left.width, right: right.width, x: handle.x, y: handle.y + handle.height / 2 };
      })()`);
      const before = await split();
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: before.x, y: before.y });
      await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: before.x, y: before.y, button: 'left', clickCount: 1 });
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: before.x + 60, y: before.y, buttons: 1 });
      await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: before.x + 60, y: before.y, button: 'left', clickCount: 1 });
      await wait(170);
      const after = await split();
      assert.ok(after.left > before.left + 30 && after.right >= (after.left + after.right) * 0.64 - 1, JSON.stringify({before,after}));
      await resize(1024, 680);
      await checkGrid(14, 16);
      await until(atLatest);
      await click(row(1));
      await until("document.querySelector('.cx-thread')?.innerText.includes('gold foil')");
      await click(row(0));
      await until("document.querySelector('.cx-thread')?.innerText.includes('哑光纸')");
      await until(atLatest);
      await shot('minimum');
      const pointer = await evaluate(`(() => {
        const r = document.querySelector('.cx-thread-viewport').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      await call('Input.dispatchMouseEvent', { type: 'mouseWheel', ...pointer, deltaX: 0, deltaY: -80 });
      await until('!' + atLatest);
      await resize(1024, 650);
      assert.equal(await evaluate(atLatest), false, 'Resizing must respect a reader browsing older messages');
      await click('[aria-label=回到最新消息]');
      await until(atLatest);
      await resize(390, 680);
      await checkGrid(8, 8);
      await shot('compact');
      await resize(320, 568);
      await checkGrid(8, 8);
      await resize(1440, 810);
      await until("document.querySelector('[data-chat-layout=double]')");
      failNextStar = true;
      await click('[aria-label=标记星标]');
      await until("document.body.innerText.includes('星标更新失败')");
      assert.equal(stars.size, 0);
      assert.ok(await evaluate("!!document.querySelector('[aria-label=标记星标]:not(:disabled)')"));
      await click('[aria-label=标记星标]');
      await until("document.querySelector('[aria-label=取消星标]')");
      assert.deepEqual([...stars], [responses[0][0] + ':same-thread']);
      await click('nav[aria-label=会话分类] [data-workspace-row=starred]');
      await until("document.querySelectorAll('[data-chat-row-key]').length === 1");
      await click(row(0));
      await click('[aria-label=取消星标]');
      await until("document.querySelectorAll('[data-chat-row-key]').length === 0");
      await click('nav[aria-label=会话分类] [data-workspace-row=all]');
      await resize(1200, 330);
      await checkGrid(14, 16);
      assert.ok(await evaluate(`(() => {
        const scroller = document.querySelector('[data-channel-scroll]');
        const management = document.querySelector('[data-conversation-management]');
        const before = management.getBoundingClientRect();
        scroller.scrollTop = scroller.scrollHeight;
        return scroller.scrollTop > 0 && before.y === management.getBoundingClientRect().y
          && before.bottom <= innerHeight && scroller.getBoundingClientRect().bottom < before.top;
      })()`), 'Channel rows scroll independently above filters');
      await click('[aria-label=聊天账号筛选] [data-workspace-row="' + meta + '"]');
      await until(`[...document.querySelectorAll('[data-chat-row-key]')].every(n=>n.dataset.accountId === '${meta}')`);
      await click(row(1));
      await until("document.querySelector('.cx-thread')?.innerText.includes('gold foil')");
      await resize(1024, 600);
      await shot('window');
      await click('[aria-label=联系人信息]');
      await until("document.querySelector('[data-slot=context-panel][aria-hidden=false]')");
      await wait(400);
      await checkGrid(14, 16);
      await shot('tools');
      assert.ok(await evaluate("document.querySelector('.cx-detail-head').getBoundingClientRect().right <= document.querySelector('[data-slot=context-panel]').getBoundingClientRect().left + 1"));
      await click('[aria-label=收起上下文面板]');
      await until("document.querySelector('[data-chat-layout=double]')");
      await click('[aria-label=单列]');
      await until("!document.querySelector('.cx-detail-head') && document.querySelector('#chat-list').offsetWidth > 0");
      await click(row(1));
      await until("document.querySelector('.cx-detail-head') && !document.querySelector('.cx-list-scroll')");
      await click('[data-chat-back]');
      await resize(570, 490);
      await click('[aria-label=展开侧栏]');
      await click('[aria-label=聊天账号筛选] [data-workspace-row=all]');
      await until("document.querySelectorAll('[data-chat-row-key]').length >= 6");
      assert.ok(await evaluate("document.documentElement.scrollWidth <= innerWidth"));
      console.log('Chat modes, scoped stars, channel filters, drag, compact navigation and contact rail passed.');
      break audit;
    }
    if (wechatAudit) {
      const id = responses.at(-1)[0];
      const row = JSON.stringify('[data-chat-row-key="' + id + ':same-thread"]');
      await until('!!document.querySelector(' + row + ')');
      await evaluate('document.querySelector(' + row + ').click()');
      await until("document.querySelector('.cx-thread')?.innerText.includes('History from 微信测试账号')");
      assert.equal(await evaluate("document.querySelectorAll('[aria-label=选择聊天附件], [aria-label=快捷回复选项], [aria-label=引用回复]').length"), 0);
      await evaluate("document.querySelector('textarea[aria-label=输入回复]').focus()");
      await call('Input.insertText', { text: '微信测试回复' });
      await until("!document.querySelector('button[aria-label=发送回复]').disabled");
      await evaluate("document.querySelector('button[aria-label=发送回复]').click()");
      await until("document.body.innerText.includes('微信回复窗口已关闭，请用绑定的微信再发一条消息。')");
      assert.equal(chatReplyRequests.length, 1);
      assert.equal(chatReplyRequests[0].connectionId, id);
      assert.equal(chatReplyRequests[0].text, '微信测试回复');
      assert.equal(await evaluate("document.querySelector('textarea[aria-label=输入回复]').value"), '微信测试回复');
      console.log('WeChat chat: scoped text reply, expired context and retained draft passed.');
      break audit;
    }
    if (profileAudit) {
      const row = (index) => 'document.querySelector(' + JSON.stringify('[data-chat-row-key="' + responses[index][0] + ':same-thread"]') + ')';
      const calls = () => unifiedRequests.filter(({ path }) => path.endsWith('/participant'));
      await until(row(0) + "?.innerText.includes('Linked visitor')");
      const photo = 'img[src="' + fixturePhoto + '"]';
      await until(row(1) + '?.querySelector(' + JSON.stringify(photo) + ')?.naturalWidth === 1');
      assert.deepEqual(calls().map(r => r.body.connectionId), [meta], 'only visible Instagram profiles are prefetched');
      assert.ok(!unifiedRequests.some(r => r.path.endsWith('/messages') || r.path.endsWith('/mark-read')));
      assert.ok(!await evaluate(row(1) + ".innerText.includes('Linked visitor')"));
      assert.ok(profileBatches.every(batch => batch.length > 0 && batch.length <= 100));
      const keys = profileBatches.flat();
      assert.ok(keys.some(key => key.identityScope === 'meta:' + meta && key.externalValue === 'shared-person'));
      assert.ok(keys.some(key => key.identityScope === 'website-conversation:' + responses[2][0] && key.externalValue === 'same-thread'));
      await evaluate(row(1) + '.click()');
      await until("document.querySelector('.cx-visitor')?.innerText.includes('Meta visitor')");
      await evaluate("document.querySelector('button[aria-label=联系人信息]').click()");
      await until("document.querySelector('[aria-label=对话信息]')?.innerText.includes('scoped_handle')");
      await assertContextPanelHeader(evaluate, '.cx-detail-head', '联系人信息');
      await until('document.querySelectorAll(' + JSON.stringify(photo) + ').length >= 2');
      await until('document.querySelector(' + JSON.stringify('[aria-label=联系人资料] ' + photo) + ')?.naturalWidth === 1');
      assert.equal(calls().length, 1);
      assert.equal(calls()[0].body.connectionId, meta);
      if (pendingInstagramAudit) {
        await until("document.querySelector('.cx-thread')?.innerText.includes('History from')");
        assert.equal(await evaluate("!!document.querySelector('textarea[aria-label=输入回复], [aria-label=标记星标]')"), false);
        assert.ok(!receipts().includes(meta), 'preview must not emit a read receipt before webhook verification');
        console.log('Pending Instagram: inbox, history and participant profile read without enabling writes or read receipts.');
        break audit;
      }
      await evaluate("document.querySelector('[aria-label=返回会话列表]').click()");
      await until(row(1) + '?.querySelector(' + JSON.stringify(photo) + ')?.naturalWidth === 1');
      await evaluate(row(3) + '.click()');
      await until("document.querySelector('.cx-visitor')?.innerText.includes('Read-only Meta')");
      await until("document.querySelector('.cx-thread')?.innerText.includes('History from Read-only Meta')");
      for (let i = 0; i < 150 && calls().length < 2; i++) await wait(60);
      assert.equal(calls().length, 2);
      assert.equal(calls()[1].body.connectionId, responses[3][0]);
      assert.ok(!await evaluate("document.querySelector('[aria-label=对话信息]')?.innerText.includes('scoped_handle')"));
      await evaluate("document.querySelector('[aria-label=返回会话列表]').click()");
      await until(row(0) + "?.querySelector('.cx-avatar-gradient')?.innerText === 'LV'");
      const avatarStyle = await evaluate(row(0) + ".querySelector('.cx-avatar-gradient').getAttribute('style')");
      await evaluate(row(0) + '.click()');
      await until("document.querySelector('[aria-label=联系人资料] .cx-avatar-gradient')?.innerText === 'LV'");
      assert.equal(await evaluate("document.querySelector('[aria-label=联系人资料] .cx-avatar-gradient').getAttribute('style')"), avatarStyle);
      assert.equal(calls().length, 2);
      await evaluate("document.querySelector('[aria-label=返回会话列表]').click()");
      await until("document.querySelector('[aria-label=刷新会话]')");
      await evaluate(`document.querySelector('[aria-label=聊天账号筛选] [data-workspace-row="${meta}"]').click()`);
      profileGrid = true;
      await evaluate("document.querySelector('[aria-label=刷新会话]').click()");
      const peerRow = i => "document.querySelector('[data-chat-row-key=\"" + meta + ":peer-" + i + "\"]')";
      await until(peerRow(0) + "?.querySelector('strong').innerText === 'customer_0'");
      const gridCalls = () => calls().slice(2).map(r => r.body.externalThreadKey);
      for (let i = 0; i < 100 && gridCalls().length < 2; i++) await wait(30);
      assert.equal(gridCalls().length, 2, 'limit concurrent requests for visible rows');
      assert.ok(!gridCalls().includes('peer-39'));
      await evaluate("document.querySelector('.cx-list-scroll').scrollTop = document.querySelector('.cx-list-scroll').scrollHeight");
      await until(peerRow(39) + "?.querySelector('strong').innerText === 'customer_39'");
      for (let i = 0; i < 100 && gridCalls().length < 4; i++) await wait(30);
      assert.equal(gridCalls().length, 4, 'new visible rows replace cancelled work before blocked responses arrive');
      releaseProfiles.resolve();
      await until(peerRow(38) + '?.querySelector(' + JSON.stringify(photo) + ')?.naturalWidth === 1');
      await until(peerRow(39) + "?.querySelector('.cx-avatar-gradient')?.innerText === 'C'");
      assert.ok(gridCalls().includes('peer-39') && !gridCalls().includes('peer-19'));
      // The same peer ID and connection under a new grant must not reuse
      // the previous display name or image, even inside the 5-minute TTL.
      profileGrid = false;
      resetInstagramProfile = true;
      metaAuthGeneration = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
      await evaluate("import('/src/lib/query-client.ts').then(m=>m.appQueryClient.invalidateQueries({queryKey:m.queryKeys.social.connections(m.getActiveCacheScopeKey())}))");
      await until(row(1) + "?.querySelector('strong').innerText === 'New visitor'");
      assert.ok(!await evaluate(row(1) + '?.querySelector(' + JSON.stringify(photo) + ')'));
      assert.ok(calls().some(r => r.body.authGeneration === metaAuthGeneration && r.body.externalThreadKey === 'same-thread'));
      console.log('Scoped CRM matching, visible Instagram avatars, scroll cancellation and permission fallback passed.');
      break audit;
    }
    if (interactionAudit) {
      chatReplyFail = false;
      const type = async (label, value) => evaluate(`(() => {
        const el = document.querySelector('textarea[aria-label="${label}"]');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      const openRow = async (index) => {
        const row = JSON.stringify('[data-chat-row-key="' + responses[index][0] + ':same-thread"]');
        await until('!!document.querySelector(' + row + ')');
        await evaluate('document.querySelector(' + row + ').click()');
        await until("document.body.innerText.includes('客户已选择快捷回复') && document.body.innerText.includes('引用 · 需要帮助吗')");
      };
      await openRow(0);
      await until("!!document.querySelector('[data-chat-echo]') && !!document.querySelector('[aria-label=快捷回复选项][type=button]')");
      assert.equal(await evaluate("document.querySelectorAll('[aria-label=引用回复]').length"), 0);
      if (!await evaluate('document.hasFocus()')) assert.ok(!unifiedRequests.some((r) => r.path.endsWith('/mark-read')));
      await call('Emulation.setFocusEmulationEnabled', { enabled: true });
      await evaluate("window.dispatchEvent(new Event('focus'))");
      for (let i = 0; i < 60 && !unifiedRequests.some((r) => r.path.endsWith('/mark-read')); i++) await wait(50);
      assert.ok(unifiedRequests.some((r) => r.path.endsWith('/mark-read')));
      await evaluate("document.querySelector('[aria-label=返回会话列表]').click()");
      await openRow(1);
      // Instagram does not expose unread counts. A focused, visible thread
      // can still acknowledge the observed inbound message once.
      for (let i = 0; i < 60 && receipts().length < 2; i++) await wait(50);
      assert.deepEqual(receipts(), [responses[0][0], responses[1][0]]);
      await evaluate("window.dispatchEvent(new Event('focus'))");
      await evaluate("Array.from(document.querySelectorAll('[aria-label=引用回复]')).at(-1).click()");
      await until("!!document.querySelector('[aria-label=取消引用]')");
      await type('输入回复', '请选择');
      await evaluate("document.querySelector('button[aria-label=快捷回复选项]').click()");
      await until("!!document.querySelector('[aria-label=快捷回复内容]')");
      await type('快捷回复内容', '确定\n确定');
      await until("document.querySelector('[aria-label=快捷回复内容]').getAttribute('aria-invalid') === 'true'");
      await type('快捷回复内容', '确定\n取消');
      await evaluate("Array.from(document.querySelectorAll('button')).find(b => b.textContent === '应用').click()");
      await until("!document.querySelector('[aria-label=快捷回复内容]')");
      await evaluate("document.querySelector('button[aria-label=发送回复]').click()");
      await until("document.body.innerText.includes('普通回复时限已过')");
      const expected = { replyToExternalMessageId: 'selection',
        quickReplies: ['确定', '取消'].map((title) => ({ title, payload: title })) };
      assert.deepEqual(chatReplyRequests[0]?.interaction, expected);
      assert.deepEqual(unifiedRequests.find((r) => r.path.endsWith('/send-intent')).body.interaction, expected);
      await type('输入回复', 'blocked');
      assert.ok(await evaluate("document.querySelector('button[aria-label=发送回复]').disabled"));
      assert.equal(chatReplyRequests.length, 1);
      assert.deepEqual(receipts(), [responses[0][0], responses[1][0]]);
      console.log('Chat interactions verified selection, quote eligibility, reply buttons, receipt cursor, echo and closed window.');
      break audit;
    }
    if (mediaAudit) {
      chatReplyFail = false;
      const input = "document.querySelector('input[aria-label=选择聊天附件]')";
      const send = "document.querySelector('button[aria-label=发送回复]')";
      for (const [index, fileIndex] of [[2, 1], [1, 0], [0, 3]]) {
        const row = JSON.stringify('[data-chat-row-key="' + responses[index][0] + ':same-thread"]');
        await until('!!document.querySelector(' + row + ')');
        await evaluate('document.querySelector(' + row + ').click()');
        await until(input + ' && !' + input + '.disabled && ' + input + '.accept.includes(".pdf") === ' + (index === 2));
        if (index === 2) {
          await until("document.querySelector('[data-chat-image] img')?.naturalWidth === 1");
          await until("document.body.innerText.includes('voice.wav') && document.body.innerText.includes('clip.mp4')");
          const imageReads = () => downloadQueries.filter(q => q.connectionId === responses[2][0] && q.id === mediaFiles[0].id).length;
          const beforeReturn = imageReads();
          await evaluate("document.querySelector('[aria-label=返回会话列表]').click()");
          await until("!document.querySelector('[data-chat-image] img')");
          await evaluate('document.querySelector(' + row + ').click()');
          await until("document.querySelector('[data-chat-image] img')?.naturalWidth === 1");
          assert.equal(imageReads(), beforeReturn, 'returning to the same history snapshot should reuse the image');
          denyNote = true;
          await evaluate("document.querySelector('[aria-label=\"下载 note.txt\"]').click()");
          await until("document.body.innerText.includes('附件暂不可用')");
          denyNote = false;
          await evaluate("document.querySelector('[aria-label=\"预览 note.txt\"]').click()");
          await until("document.body.innerText.includes('fixture note body')");
          assert.ok(!await evaluate("document.body.innerText.includes('附件暂不可用')"));
          await evaluate("document.querySelector('[aria-label=\"预览 voice.wav\"]').click()");
          await until("document.querySelector('audio[controls]')?.readyState > 0");
          // Use Chromium's own silent canvas recorder for a decodable local fixture.
          videoBytes = await evaluate(`(async () => {
            if (!MediaRecorder.isTypeSupported('video/mp4')) return null;
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 32;
            const ctx = canvas.getContext('2d');
            const stream = canvas.captureStream(10);
            const recorder = new MediaRecorder(stream, { mimeType: 'video/mp4' });
            const result = new Promise(resolve => { recorder.ondataavailable = e => resolve(e.data); });
            recorder.start();
            ctx.fillRect(0,0,32,32);
            await new Promise(resolve => setTimeout(resolve, 250));
            ctx.clearRect(0,0,32,32);
            await new Promise(resolve => setTimeout(resolve, 180));
            recorder.stop();
            const data = new Uint8Array(await (await result).arrayBuffer());
            stream.getTracks().forEach(track => track.stop());
            return btoa(String.fromCharCode(...data));
          })()`);
          if (videoBytes) {
            await evaluate("document.querySelector('[aria-label=\"预览 clip.mp4\"]').click()");
            await until("document.querySelector('video[controls]')?.videoWidth === 32");
            console.log('Decoded an MP4 from the authenticated chat download.');
          }
        }
        const file = mediaFiles[fileIndex];
        await evaluate(`(() => {
          const picker = ${input};
          const transfer = new DataTransfer();
          transfer.items.add(new File(['fixture'], ${JSON.stringify(file.filename)}, { type: ${JSON.stringify(file.mediaType)} }));
          picker.files = transfer.files;
          picker.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await until('!' + send + '.disabled');
        if (index === 2) {
          await evaluate(send + '.click()');
          await until("document.body.innerText.includes('附件上传失败')");
          assert.equal(chatReplyRequests.length, 0);
          assert.equal(uploads.length, 0);
          chatReplyFail = true;
          await evaluate(send + '.click()');
          await until("document.body.innerText.includes('发送结果未确认')");
          assert.equal(uploads.length, 1);
          chatReplyFail = false;
        }
        await evaluate(send + '.click()');
        await until(input + ' && !' + input + '.disabled');
        assert.equal(uploads.at(-1)?.filename, file.filename);
        assert.equal(chatReplyRequests.at(-1)?.attachmentId, file.id);
        assert.equal(chatReplyRequests.at(-1)?.connectionId, responses[index][0]);
        assert.equal(chatReplyRequests.at(-1)?.text, '');
        assert.ok(!JSON.stringify(chatReplyRequests.at(-1)).includes('fixture'));
        await evaluate("document.querySelector('[aria-label=返回会话列表]').click()");
        if (index !== 2) assert.match(unifiedRequests.filter((r) => r.path.endsWith('/send-intent')).at(-1).body.attachmentSha, /^[a-f0-9]{64}$/);
      }
      assert.equal(uploads.length, 3);
      assert.equal(chatReplyRequests.length, 4);
      assert.equal(chatReplyRequests[0].idempotencyKey, chatReplyRequests[1].idempotencyKey);
      assert.equal(chatReplyRequests[0].attachmentId, chatReplyRequests[1].attachmentId);
      // The same message, file and thread remain visible after reauthorization.
      // An old response must not save anything under the new authority.
      const peerRow = JSON.stringify('[data-chat-row-key="' + meta + ':same-thread"]');
      await evaluate('document.querySelector(' + peerRow + ').click()');
      await until("document.querySelector('[data-chat-image] img')?.naturalWidth === 1");
      const oldImage = await evaluate("document.querySelector('[data-chat-image] img').src");
      await evaluate(`(() => {
        window.savedChatFiles = [];
        document.addEventListener('click', e => {
          if (e.target instanceof HTMLAnchorElement && e.target.download) {
            e.preventDefault();
            window.savedChatFiles.push(e.target.download);
          }
        }, true);
        document.querySelector('[aria-label="下载 note.txt"]').click();
      })()`);
      for (let i = 0; i < 100 && !pendingDownload; ++i) await wait(30);
      assert.ok(pendingDownload);
      metaAuthGeneration = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
      await evaluate("import('/src/lib/query-client.ts').then(m=>m.appQueryClient.invalidateQueries({queryKey:m.queryKeys.social.connections(m.getActiveCacheScopeKey())}))");
      await until("document.querySelector('[data-chat-image] img')?.naturalWidth === 1 && document.querySelector('[data-chat-image] img').src !== " + JSON.stringify(oldImage));
      assert.ok(downloadQueries.some(q => q.authGeneration === metaAuthGeneration && q.id === mediaFiles[0].id));
      releaseOldDownload.resolve();
      await pendingDownload.promise;
      await evaluate("document.querySelector('[aria-label=\"下载 renewed.txt\"]').click()");
      await until("window.savedChatFiles.includes('renewed.txt')");
      assert.deepEqual(await evaluate('window.savedChatFiles'), ['renewed.txt']);
      assert.ok(downloadQueries.some(q => q.authGeneration === metaAuthGeneration && q.id === mediaFiles[1].id));
      imageWithdrawn = true;
      await evaluate("document.querySelector('[aria-label=\"下载 photo.png\"]').click()");
      await until("document.body.innerText.includes('附件暂不可用')");
      assert.ok(!await evaluate("document.querySelector('[data-chat-image] img')"));
      assert.deepEqual(await evaluate('window.savedChatFiles'), ['renewed.txt'], 'preview bytes cannot bypass a withdrawn file');
      historyUnverified = true;
      await evaluate(`import('/src/lib/query-client.ts').then(m=>m.appQueryClient.invalidateQueries({
        queryKey:m.queryKeys.social.connectionMessagesScope(m.getActiveCacheScopeKey(),${JSON.stringify(meta)})
      }))`);
      await until("!document.querySelector('[aria-label=\"下载 renewed.txt\"]')");
      console.log('Chat media validated scoped binary transfers, image and text previews, platform file filters and attachment-only sends.');
      break audit;
    }
    if (syncAudit) {
      const select = async (id) => {
        const selector = JSON.stringify('[data-chat-row-key="' + id + ':same-thread"]');
        await until('!!document.querySelector(' + selector + ')');
        await evaluate('document.querySelector(' + selector + ').click()');
      };
      const panel = 'document.querySelector(\'[aria-label="对话信息"]\')?.innerText';
      await select(responses[0][0]);
      await until("!!document.querySelector('button[aria-label=联系人信息]')");
      await evaluate("document.querySelector('button[aria-label=联系人信息]').click()");
      await until(panel + "?.includes('zernio-fixture-0')");
      await until("document.querySelector('.cx-thread')?.innerText.includes('已送达')");
      assert.ok(await evaluate(panel + "?.includes('Zernio')"));
      assert.ok(await evaluate(panel + "?.includes('5')"));
      // Separate React and query clients with the same account, no push
      // permissions. Both use the HTTP bridge and see one provider event.
      await evaluate(`(() => {
        const peer = document.createElement('iframe');
        peer.id = 'second-desk';
        peer.src = '/app/chat?conversation=' + encodeURIComponent('${responses[0][0]}:same-thread');
        document.body.append(peer);
        return true;
      })()`);
      const otherThread = "document.querySelector('#second-desk')?.contentDocument?.querySelector('.cx-thread')?.innerText";
      await until(otherThread + "?.includes('已送达')");
      const reads = () => unifiedRequests.filter(({body,path}) => body.connectionId === meta && path.endsWith('/conversations')).length;
      const before = reads();
      changeRevision++;
      await until(panel + "?.includes('zernio-fixture-1')");
      await until("document.querySelector('.cx-thread')?.innerText.includes('已读')");
      await until(otherThread + "?.includes('已读')");
      assert.ok(await evaluate(panel + "?.includes('6')"));
      changeRevision++;
      await until("document.querySelector('.cx-thread')?.innerText.includes(' v2')");
      assert.ok(await evaluate("document.querySelector('.cx-thread')?.innerText.includes('已读')"),
        'a delayed history must not demote the earlier read receipt');
      await until(otherThread + "?.includes(' v2')");
      assert.ok(await evaluate(otherThread + "?.includes('已读')"));
      assert.equal(reads(), before, 'change must not refresh the other account');
      await evaluate("document.querySelector('#second-desk').remove()");
      await evaluate("document.querySelector('[aria-label=返回会话列表]').click()");
      await select(meta);
      await until(panel + "?.includes('meta-fixture-0')");
      assert.ok(await evaluate(panel + "?.includes('Meta 官方')"));
      assert.ok(!await evaluate(panel + "?.includes('zernio-fixture')"));
      assert.ok(!await evaluate(panel + "?.includes('未读消息')"));
      await until("document.querySelector('.cx-thread')?.innerText.includes('已送达')");
      assert.deepEqual(contactScopes.filter(([scope], index) =>
        index === 0 || scope !== contactScopes[index - 1][0]), [
        ['zernio:' + responses[0][0], responses[0][0]], ['meta:' + meta, meta],
      ]);
      await evaluate("document.querySelector('[aria-label=返回会话列表]').click()");
      const more = "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='加载更多')";
      await until('!!' + more);
      await evaluate(more + ".click()");
      const oldRow = `document.querySelector('[data-chat-row-key="${responses[2][0]}:old-thread"]')`;
      const oldCloud = `document.querySelector('[data-chat-row-key="${cloudConnectionId}:US.12345"]')`;
      await until(oldRow + "?.classList.contains('cx-unread')");
      await until(oldCloud + "?.classList.contains('cx-unread')");
      changeRevision++;
      await until(oldRow + "?.classList.contains('cx-unread') === false");
      await until(oldCloud + "?.classList.contains('cx-unread') === false");
      assert.ok(unifiedRequests.some(({body}) => body.connectionId === cloudConnectionId &&
        body.trackedUnread?.includes(olderCloudId)));
      assert.ok(!unifiedRequests.some(({body}) => body.connectionId !== cloudConnectionId &&
        body.trackedUnread?.includes(olderCloudId)));
      assert.ok(unifiedRequests.some(({body}) => body.connectionId === responses[2][0] &&
        body.trackedUnread?.includes(olderWebsiteId)));
      const currentCloud = `document.querySelector('[data-chat-row-key="${cloudConnectionId}:12025550198"]')`;
      await call('Emulation.setFocusEmulationEnabled', { enabled: true });
      await evaluate(currentCloud + '.click()');
      const cloudReads = () => unifiedRequests.filter(r => r.path.endsWith('/mark-read') &&
        r.body.connectionId === cloudConnectionId).map(r => r.body.seenMessageId);
      await until("document.querySelector('.cx-thread')?.innerText.includes('能先寄两份样品吗')");
      for (let i=0; i<60 && !cloudReads().length; i++) await wait(50);
      assert.deepEqual(cloudReads(), ['wamid.a']);
      await evaluate("document.querySelector('[aria-label=返回会话列表]').click()");
      await until(currentCloud + "?.classList.contains('cx-unread') === false");
      cloudRead = false;
      changeRevision++;
      await until(currentCloud + "?.classList.contains('cx-unread')");
      await evaluate(currentCloud + '.click()');
      await until("document.querySelector('.cx-thread')?.innerText.includes('GR-1024')");
      for (let i=0; i<60 && cloudReads().length<2; i++) await wait(50);
      assert.deepEqual(cloudReads(), ['wamid.a','wamid.a']);
      changeRevision++;
      await until("document.querySelector('.cx-thread')?.innerText.includes('订单还有一张小卡')");
      const triggerRead = () => evaluate(`new Promise(resolve => {
        window.dispatchEvent(new Event('focus'));
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
      })`);
      await triggerRead();
      assert.equal(cloudReads().length, 2, 'do not overlap Cloud receipts for the same inbound id');
      releaseCloudReceipt();
      for (let i=0; i<60 && cloudReads().length<3; i++) await wait(50);
      assert.deepEqual(cloudReads(), ['wamid.a','wamid.a','wamid.a'], 'a delayed 1 → 1 unread change must be acknowledged without reopening');
      await triggerRead();
      assert.equal(cloudReads().length, 3, 'focus must not resend the same Cloud receipt');
      if (screenshotDir) {
        // Capture a separate official-only fixture via the same real controls.
        cloudPreview = true;
        responses[1][3] = 'mori.print';
        responses[2][3] = '森印独立站';
        responses[3][3] = 'Mori Print Studio';
        await call('Emulation.setDeviceMetricsOverride', { width: 1580, height: 920, deviceScaleFactor: 1, mobile: false });
        await evaluate("document.querySelector('[aria-label=返回会话列表]').click()");
        changeRevision++;
        await until("document.querySelector('[aria-label=聊天账号筛选]')?.innerText.includes('@mori.print')");
        await until(oldCloud + "?.offsetWidth");
        await until("document.querySelector('button[aria-label=双列]')?.offsetWidth");
        await evaluate("document.querySelector('button[aria-label=双列]').click()");
        await until("document.querySelector('[data-chat-layout=double]')");
        await evaluate(`document.querySelector('[aria-label=聊天账号筛选] [data-workspace-row="${cloudConnectionId}"]').click()`);
        await until(currentCloud + "?.offsetWidth");
        await evaluate(currentCloud + '.click()');
        await until("document.querySelector('.cx-thread')?.innerText.includes('已送达')");
        if (!await evaluate("document.querySelector('[aria-label=对话信息]')?.offsetWidth")) {
          await evaluate("document.querySelector('[aria-label=联系人信息]').click()");
        }
        await until("document.querySelector('[aria-label=对话信息]')?.innerText.includes('WhatsApp')");
        await until("Array.from(document.querySelectorAll('.cx-nav img')).every(image => image.naturalWidth > 0)");
        await until("document.fonts.status === 'loaded' && ((v) => v && v.scrollHeight - v.clientHeight - v.scrollTop <= 1)(document.querySelector('.cx-thread-viewport'))");
        const shot = await call('Page.captureScreenshot', { format: 'png' });
        await writeFile(join(screenshotDir, 'whatsapp-cloud-chat.png'), Buffer.from(shot.data, 'base64'));
      }
      console.log('Two workspaces sync receipts and contacts, including older unread rows, without cross-connection refresh.');
      break audit;
    }
    if (providerUnavailableAudit) {
      await until("document.body.innerText.includes('部分连接暂时无法读取（Meta 官方）')");
      await until(`!!document.querySelector('[data-chat-row-key="' + ${JSON.stringify(responses[3][0])} + ':same-thread"]')`);
      assert.ok(!unifiedRequests.some(({ body }) => body.connectionId === responses[1][0]));
      assert.ok(!unifiedRequests.some(({ body, path }) => path.endsWith('/conversations') && body.connectionId === responses[3][0] && body.archived));
      console.log('Unavailable Meta integration warning does not suppress another verified Meta connection or query unsupported archive.');
      break audit;
    }
    if (providerLabelsAudit) {
      await until("document.querySelectorAll('[data-chat-row-key]').length>=6");
      const labels = await evaluate(`[...document.querySelector('[aria-label="聊天账号筛选"]').querySelectorAll('button')].map(b=>b.textContent.trim())`);
      assert.ok(labels.some(label => label.includes('Studio Business') && label.includes('Zernio')));
      assert.ok(labels.some(label => label.includes('Studio Business') && label.includes('Meta 官方')));
      const metaRow = '[data-chat-row-key="' + meta + ':same-thread"]';
      assert.ok(await evaluate(`document.querySelector(${JSON.stringify(metaRow)}).innerText.includes('Meta 官方')`));
      await evaluate(`document.querySelector(${JSON.stringify(metaRow)}).click()`);
      await until("document.querySelector('.cx-visitor')?.innerText.includes('Meta 官方')");
      await until("document.body.innerText.includes('Instagram 仅提供此会话最近 20 条消息的详情') && document.body.innerText.includes('回复须符合平台规定的时限')");
      assert.ok(!unifiedRequests.some(({ body, path }) => path.endsWith('/messages') && body.connectionId === responses[0][0]));
      assert.ok(!unifiedRequests.some(({ body, path }) => path.endsWith('/conversations') && body.connectionId === meta && body.archived));
      const cadence = await evaluate(`Promise.all([import('/src/services/chat/cache.ts'),import('/src/lib/query-client.ts')]).then(([chat, cache]) => {
        const scope = cache.getMemoryCacheScope();
        const target = ${JSON.stringify(meta)}, other = ${JSON.stringify(responses[0][0])};
        chat.setChatTransportHealth(scope, true);
        const unproven = chat.chatPollingInterval(target);
        chat.invalidateChatNotification({type:'chat_connection_conversation', connectionId:target,externalThreadKey:'same-thread',channel:'instagram'});
        const proven = chat.chatPollingInterval(target), unrelated = chat.chatPollingInterval(other);
        chat.setChatTransportHealth(scope, false);
        return {unproven,proven,unrelated,disconnected:chat.chatPollingInterval(target)};
      })`);
      assert.deepEqual(cadence, {unproven:30000,proven:90000,unrelated:30000,disconnected:30000});
      await evaluate("document.querySelector('[aria-label=返回会话列表]').click()");
      await evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('未读会话')).click()");
      await until("document.body.innerText.includes('未读统计仅包含可提供可信未读数量的渠道')");
      console.log('Identical business names visibly identify provider; recent history, provider window and unread capability are truthful; only selected connection reads.');
      break audit;
    }
    await until("!!document.querySelector('[aria-label=输入回复]')");
    await evaluate(`(() => {
      const input = document.querySelector('[aria-label=输入回复]');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'unsent operator draft 中文');
      input.dispatchEvent(new Event('input', { bubbles:true }));
    })()`);
    await until("document.querySelector('[aria-label=输入回复]').value==='unsent operator draft 中文'");
    metaRevision = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const refreshDirectory = () => evaluate("import('/src/lib/query-client.ts').then(m=>m.appQueryClient.invalidateQueries({queryKey:m.queryKeys.social.connections(m.getActiveCacheScopeKey())}))");
    await refreshDirectory();
    await until("document.body.innerText.includes('History from Meta Studio') && !!document.querySelector('[aria-label=输入回复]')");
    assert.equal(await evaluate("document.body.innerText.includes('最近 20 条消息')"), false, 'Short Instagram threads should not imply that history is missing');
    for (let i = 0; i < 60 && !unifiedRequests.some(({ body })=>body.connectionId===meta&&body.configurationRevision===metaRevision); i++) await wait(50);
    assert.ok(unifiedRequests.some(({ body })=>body.connectionId===meta&&body.configurationRevision===metaRevision));
    await until("document.body.innerText.includes('History from Meta Studio') && !!document.querySelector('[aria-label=输入回复]')");
    assert.equal(await evaluate("document.querySelector('[aria-label=输入回复]').value"), 'unsent operator draft 中文',
      'same authorization/config revision change cannot discard a draft');
    metaAuthGeneration = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    await refreshDirectory();
    await until("document.body.innerText.includes('History from Meta Studio') && document.querySelector('[aria-label=输入回复]')?.value===''");
    assert.equal(chatReplyRequests.length, 0);
    console.log('Draft remains across a configuration revision but never crosses real reauthorization; no send.');
    break audit;
  }

  if (partialProviderAudit || gapAudit) {
    const until = async (condition) => {
      for (let i = 0; i < 200; i++) {
        if (await evaluate(`Boolean(document.body) && (${condition})`)) return;
        await wait(60);
      }
      throw Error('Not observed: ' + condition + ' ' + await evaluate('document.body?.innerText.slice(-1000)'));
    };
    await call('Page.navigate', { url: BASE_URL + '/app/chat' });
    if (partialProviderAudit) {
      await until("document.body.innerText.includes('无法确认列表为空')");
      assert.equal(await evaluate("document.body.innerText.includes('暂无会话')"), false);
      partialBlank = false;
      await call('Page.navigate', { url: BASE_URL + '/app/chat?conversation=' + encodeURIComponent(responses[2][0] + ':old-thread') });
      await until("document.body.innerText.includes('History from Website Studio')");
      assert.ok(unifiedRequests.some(({ body }) => body.connectionId === responses[2][0] && body.cursor));
      assert.ok(!unifiedRequests.some(({ body }) => body.connectionId === responses[0][0] && body.cursor),
        'an independent notification deep link must page only the target healthy connection');
      console.log('Partial provider failure cannot masquerade as an empty inbox or block another connection’s deep link.');
      break audit;
    }
    const loadList = async () => {
      await until("[...document.querySelectorAll('button')].some(b => b.textContent.trim()==='加载更多')");
      await evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='加载更多').click()");
    };
    await until("document.body.innerText.includes('base-2')");
    await loadList();
    await until("document.body.innerText.includes('base-1')");
    gapStage = 'new';
    await evaluate("document.querySelector('[aria-label=刷新会话]').click()");
    await until("document.body.innerText.includes('new-2')");
    await loadList();
    await until("document.body.innerText.includes('new-1')");
    assert.ok(unifiedRequests.some(({ body }) => body.cursor === 'new-tail'));
    assert.ok(!await evaluate("document.body.innerText.includes('WRONG-old-tail')"));
    // Test the same gap independently for message history.
    gapStage = 'initial';
    await call('Page.navigate', { url: BASE_URL + '/app/chat?conversation=' + encodeURIComponent(responses[2][0] + ':base-2') });
    await until("document.body.innerText.includes('msg2')");
    await evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='加载更早消息').click()");
    await until("document.body.innerText.includes('msg1')");
    gapStage = 'new';
    await evaluate(`import('/src/services/chat/cache.ts').then(m => m.refreshChatConnection(${JSON.stringify(responses[2][0])}, 'base-2'))`);
    // This fixture's refreshed list no longer includes base-2 initially, so
    // drive its link through the missing gap and restore the exact target.
    await until("document.body.innerText.includes('msg4')");
    await evaluate("[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='加载更早消息').click()");
    await until("document.body.innerText.includes('msg3')");
    assert.ok(unifiedRequests.some(({ body }) => body.cursor === 'new-msg'));
    console.log('Non-overlapping list/history head resets to fresh cursor and fills intermediate gap.');
    break audit;
  }

  if (providerAudit) {
    const until = async (condition) => {
      for (let i = 0; i < 200; i++) {
        if (await evaluate(`Boolean(document.body) && (${condition})`)) return;
        await wait(60);
      }
      throw Error('Not observed: ' + condition + ' ' + await evaluate('document.body?.innerText.slice(-1500)'));
    };
    const zernio = responses[0][0], meta = responses[1][0], native = responses[2][0];
    await call('Page.navigate', { url: BASE_URL + '/app/chat' });
    await until(`[...${JSON.stringify([zernio, meta, native])}].every(id => !!document.querySelector('[data-chat-row-key="' + id + ':same-thread"]'))`);
    assert.equal(inboxPageRequests.length, 0, 'new UI never falls through to legacy routes when connection API succeeds (even identical verified native business identities retain distinct connections)');
    assert.ok(!unifiedRequests.some(({ body }) => body.connectionId === responses[4][0]), 'disabled connections never load');
    const openRow = async (id) => {
      // Each connection loads independently, including the fourth, read-only Meta account.
      const row = JSON.stringify('[data-chat-row-key="' + id + ':same-thread"]');
      await until('!!document.querySelector(' + row + ')');
      await evaluate('document.querySelector(' + row + ').click()');
      await until(`document.body.innerText.includes(${JSON.stringify('History from ' + responses.find((r) => r[0] === id)[3])})`);
    };
    await openRow(responses[3][0]);
    assert.equal(await evaluate("!!document.querySelector('[aria-label=输入回复]')"), false, 'capability false must hide reply');
    await evaluate("document.querySelector('[aria-label=返回会话列表]').click()");
    const inputReply = async () => {
      await until('!!document.querySelector("[aria-label=输入回复]")');
      await evaluate(`(() => {
        const input = document.querySelector('[aria-label=输入回复]');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'synthetic unified reply');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await until('!document.querySelector("[aria-label=发送回复]")?.disabled');
      await evaluate('document.querySelector("[aria-label=发送回复]").click()');
    };
    // Simulate upgrading a browser with an unresolved old-route attempt.
    await evaluate(`Promise.all([import('/src/lib/query-client.ts'), import('/src/features/chat/chat-reply-attempt.ts')])
      .then(async ([cache, attempts]) => {
        const key = attempts.chatReplyAttemptStorageKey(cache.getActiveCacheScopeKey(), 'same-account', 'same-thread');
        const digest = await attempts.chatReplyFingerprint(key, 'synthetic unified reply');
        return attempts.saveChatReplyAttempts(key, new Map([[digest, '77777777-7777-4777-8777-777777777777']]));
      })`);
    await call('Page.navigate', { url: BASE_URL + '/app/chat?conversation=' + encodeURIComponent('same-account:same-thread') });
    await until("document.body.innerText.includes('History from Zernio Studio')");
    chatReplyFail = false;
    await inputReply();
    await until("document.body.innerText.includes('此前回复只有本地未确认记录')");
    assert.equal(chatReplyRequests.length, 0, 'old marker has unknown authorization, never replay automatically');
    await evaluate("[...document.querySelectorAll('button')].find(button=>button.textContent.trim()==='核对发送结果').click()");
    await until("document.body.innerText.includes('核对聊天回复的发送结果')");
    await evaluate("[...document.querySelectorAll('button')].find(button=>button.textContent.trim()==='我已核实：未发送').click()");
    await until("document.body.innerText.includes('已记录人工核实未发送')");
    assert.equal(chatReplyRequests.length, 0, 'local-only resolution does not itself send');
    assert.equal(intentResolutions.length, 0, 'no server resolution invented for local-only legacy marker');
    await evaluate('document.querySelector("[aria-label=发送回复]").click()');
    await until("document.body.innerText.includes('已提交，送达状态以平台回执为准')");
    assert.equal(chatReplyRequests[0].connectionId, zernio);
    assert.notEqual(chatReplyRequests[0].idempotencyKey, '77777777-7777-4777-8777-777777777777',
      'confirmed not-sent legacy record only permits separate, new explicit send');
    assert.equal(await evaluate("Object.keys(sessionStorage).filter(key => key.startsWith('getrich:chat-reply-attempt:')).length"), 0);
    if (legacyCapabilitiesAudit) assert.ok(!unifiedRequests.some(({ body, path }) =>
      body.connectionId === zernio && path.endsWith('/send-intent')), 'old server Zernio is not advertised as durable reconciliation');
    chatReplyRequests.length = 0;
    chatReplyFail = true;
    await evaluate("document.querySelector('[aria-label=返回会话列表]').click()");
    await openRow(meta);
    await inputReply();
    await until("document.body.innerText.includes('原文重试会沿用同一发送编号')");
    chatReplyFail = false;
    metaRevision = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    await call('Page.reload');
    await until("document.body.innerText.includes('History from Meta Studio')");
    await inputReply();
    await until("document.body.innerText.includes('已提交，送达状态以平台回执为准')");
    assert.equal(chatReplyRequests.length, 2);
    assert.equal(chatReplyRequests[0].idempotencyKey, chatReplyRequests[1].idempotencyKey);
    assert.ok(chatReplyRequests.every((body) => body.connectionId === meta && body.externalThreadKey === 'same-thread'));
    assert.notEqual(chatReplyRequests[0].configurationRevision, chatReplyRequests[1].configurationRevision);
    chatReplyFail = true;
    await inputReply();
    await until("document.body.innerText.includes('原文重试会沿用同一发送编号')");
    assert.equal(chatReplyRequests.length, 3);
    metaAuthGeneration = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    await call('Page.reload');
    await until("document.body.innerText.includes('History from Meta Studio')");
    await inputReply();
    await until("document.body.innerText.includes('账号已重新授权')");
    await wait(300);
    assert.equal(chatReplyRequests.length, 3, 'generation change must not issue another provider request for unresolved reply');
    // A durable unresolved attempt discovered on the server must not mint a
    // second UUID, even when a different browser has no stored marker.
    remoteIntent = { requestId: '88888888-8888-4888-8888-888888888888',
      authGeneration: metaAuthGeneration, text: 'synthetic unified reply' };
    await evaluate("Object.keys(sessionStorage).filter(key => key.startsWith('getrich:chat-reply-attempt:')).forEach(key => sessionStorage.removeItem(key))");
    await call('Page.reload');
    await until("document.body.innerText.includes('History from Meta Studio')");
    await inputReply();
    await until("document.body.innerText.includes('发现尚未确认的相同回复')");
    assert.equal(chatReplyRequests.length, 3);
    await evaluate("[...document.querySelectorAll('button')].find(button=>button.textContent.trim()==='核对发送结果').click()");
    await until("document.body.innerText.includes('核对聊天回复的发送结果')");
    await evaluate("[...document.querySelectorAll('button')].find(button=>button.textContent.trim()==='我已核实：未发送').click()");
    await until("document.body.innerText.includes('已记录人工核实未发送')");
    assert.equal(intentResolutions.length, 1);
    assert.equal(chatReplyRequests.length, 3, 'confirmation must not itself send');
    assert.equal(await evaluate("document.querySelector('[aria-label=输入回复]').value"), 'synthetic unified reply');
    chatReplyFail = false;
    await evaluate('document.querySelector("[aria-label=发送回复]").click()');
    await until("document.body.innerText.includes('已提交，送达状态以平台回执为准')");
    assert.equal(chatReplyRequests.length, 4);
    assert.notEqual(chatReplyRequests[3].idempotencyKey, intentResolutions[0].requestId);
    assert.ok(await evaluate("document.body.innerText.includes('synthetic unified reply') && document.body.innerText.includes('已受理')"),
      'accepted receipt immediately echoes exact message without claiming delivery');
    await evaluate("document.querySelector('[aria-label=返回会话列表]').click()");
    await openRow(native);
    assert.ok(!await evaluate("document.body.innerText.includes('History from Meta Studio')"));
    assert.ok(await evaluate("!!document.querySelector('[data-presence=online]')"), 'native provider-supplied presence is rendered');
    if (!await evaluate('document.hasFocus()')) assert.equal(nativeRead, false, 'unfocused isolated browser must not mark unread history');
    await call('Emulation.setFocusEmulationEnabled', { enabled: true });
    await evaluate("window.dispatchEvent(new Event('focus'))");
    await until("document.hasFocus()");
    for (let i = 0; i < 50 && !nativeRead; i++) await wait(100);
    assert.ok(nativeRead, 'visible native message should be marked read against actual message UUID');
    nativeDisabled = true;
    nativeRevision = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    await evaluate(`import('/src/lib/query-client.ts').then(m => m.appQueryClient.invalidateQueries({ queryKey: m.queryKeys.social.all }))`);
    await until("!document.body.innerText.includes('History from Website Studio')");
    await call('Page.navigate', { url: BASE_URL + '/app/chat?conversation=' + encodeURIComponent(meta + ':old-thread') });
    await until("document.body.innerText.includes('History from Meta Studio')");
    assert.ok(unifiedRequests.some(({ body }) => body.cursor === meta + '-tail'));
    assert.equal(inboxPageRequests.length, 0);
    console.log('Mixed providers: colliding external IDs remain separate; capability gate, Zernio explicit legacy resolution, Meta revision-safe retry, reauthorization block, durable discovery/resolution+accepted echo, native presence/read, disable and pagination passed.');
    break audit;
  }
  if (process.argv.includes('--reply-attempt-storage')) {
    const conversation = 'acc-ig-1:conv-0';
    const content = 'Secret synthetic chat reply 中文';
    const keyPrefix = 'getrich:chat-reply-attempt:';
    const until = async (condition) => {
      for (let i = 0; i < 200; i++) {
        if (await evaluate(condition)) return;
        await wait(60);
      }
      const detail = await evaluate(`({url:location.href,body:document.body.innerText.slice(-1200),value:document.querySelector('[aria-label=输入回复]')?.value,disabled:document.querySelector('[aria-label=输入回复]')?.disabled,sendDisabled:document.querySelector('[aria-label=发送回复]')?.disabled})`);
      throw Error('Not observed: ' + condition + ' ' + JSON.stringify(detail));
    };
    const openReply = async () => {
      await until('!!document.querySelector("[aria-label=输入回复]")');
      await evaluate(`(() => {
        const input = document.querySelector('[aria-label=输入回复]');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, ${JSON.stringify(content)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await until('!document.querySelector("[aria-label=发送回复]")?.disabled');
      await evaluate('document.querySelector("[aria-label=发送回复]").click()');
    };
    await call('Page.navigate', { url: `${BASE_URL}/app/chat?conversation=${encodeURIComponent(conversation)}` });
    await openReply();
    await until("document.body.innerText.includes('原文重试会沿用同一发送编号')");
    assert.equal(chatReplyRequests.length, 1, 'Only one request after an uncertain send');
    const attempt = await evaluate(`Object.entries(sessionStorage).filter(([key]) => key.startsWith(${JSON.stringify(keyPrefix)}))`);
    assert.equal(attempt.length, 1);
    assert.ok(attempt[0][0].startsWith(keyPrefix + 'v2:'));
    assert.ok(!JSON.stringify(attempt).includes(content), 'Reply text never enters sessionStorage');
    assert.equal(JSON.parse(attempt[0][1])[0][1], chatReplyRequests[0].idempotencyKey);
    await call('Page.reload');
    await until('document.readyState === "complete" && !!document.querySelector("[aria-label=输入回复]") && document.querySelector("[aria-label=输入回复]").value === ""');
    await openReply();
    await until("document.body.innerText.includes('原文重试会沿用同一发送编号')");
    assert.equal(chatReplyRequests.length, 2);
    assert.equal(chatReplyRequests[0].idempotencyKey, chatReplyRequests[1].idempotencyKey);
    chatReplyFail = false;
    await until('!document.querySelector("[aria-label=发送回复]")?.disabled');
    await evaluate('document.querySelector("[aria-label=发送回复]").click()');
    await until("document.body.innerText.includes('已提交，送达状态以平台回执为准')");
    assert.equal(chatReplyRequests.length, 3);
    assert.equal(chatReplyRequests[0].idempotencyKey, chatReplyRequests[2].idempotencyKey);
    assert.equal(await evaluate(`Object.keys(sessionStorage).filter(key => key.startsWith(${JSON.stringify(keyPrefix)})).length`), 0);
    // A new unresolved reply followed by a different authenticated identity
    // must neither expose the prior marker nor reuse its idempotency key.
    chatReplyFail = true;
    await openReply();
    await until("document.body.innerText.includes('原文重试会沿用同一发送编号')");
    assert.equal(chatReplyRequests.length, 4);
    assert.notEqual(chatReplyRequests[3].idempotencyKey, chatReplyRequests[0].idempotencyKey,
      'A new reply after confirmed success gets a new key');
    sessionEmail = 'another@example.com';
    await call('Page.reload');
    await until('document.readyState === "complete" && !!document.querySelector("[aria-label=输入回复]") && document.querySelector("[aria-label=输入回复]").value === ""');
    await until(`import('/src/lib/query-client.ts').then(m => m.getActiveCacheScopeKey().includes('another@example.com'))`);
    await until("document.body.innerText.includes('Hello from conv-0')");
    assert.equal(await evaluate(`Object.keys(sessionStorage).filter(key => key.startsWith(${JSON.stringify(keyPrefix)})).length`), 0, 'Different authenticated scope removes retired transient reply metadata');
    chatReplyFail = false;
    await openReply();
    await until("document.body.innerText.includes('已提交，送达状态以平台回执为准')");
    assert.equal(chatReplyRequests.length, 5);
    assert.notEqual(chatReplyRequests[4].idempotencyKey, chatReplyRequests[3].idempotencyKey,
      'Same provider account/conversation identifiers under a different owner cannot reuse the prior key');
    console.log('Chat uncertain reply: same scoped UUID across real reload; no plaintext; definitive success removes attempt; changed user retires old marker and key.');
    break audit;
  }
  if (deepLinkRetryAudit) {
    const linkedId = 'acc-ig-1:conv-1000';
    await call('Page.navigate', { url: `${BASE_URL}/app/chat?conversation=${encodeURIComponent(linkedId)}` });
    const until = async (condition) => {
      for (let i = 0; i < 150; i++) {
        if (await evaluate(condition)) return;
        await wait(60);
      }
      throw Error('Not observed: ' + condition);
    };
    const tailReads = () => inboxPageRequests.filter(({ cursor }) => cursor === 'page-2').length;
    await until("document.body.innerText.includes('会话链接暂时无法打开') || document.body.innerText.includes('加载下一页失败')");
    await wait(1800);
    assert.equal(tailReads(), 1, 'Do not autonomously repeat the same failed cursor');
    assert.equal(await evaluate("new URL(location.href).searchParams.get('conversation')"), linkedId);
    assert.equal(messageHistoryRequests.length, 0);
    await evaluate("document.querySelector('[aria-label=刷新会话]').click()");
    await wait(1500);
    assert.ok(inboxPageRequests.filter(({ cursor }) => !cursor).length > 1, 'Refresh checked the inbox head');
    assert.equal(tailReads(), 1, 'Refreshing the inbox head does not retry a failed linked page');
    failNextPage = false;
    await evaluate("[...document.querySelectorAll('button')].find((button) => button.textContent.trim() === '重试').click()");
    await until("document.body.innerText.includes('Hello from conv-1000')");
    assert.equal(tailReads(), 2, 'One explicit retry loads the failed cursor and opens the linked conversation');
    assert.equal(await evaluate("new URL(location.href).searchParams.get('conversation')"), linkedId);
    assert.equal(messageHistoryRequests[0]?.conversationId, 'conv-1000');
    console.log('Chat deep link: single failed page request, preserved URL, explicit retry opens target.');
    break audit;
  }
  await call('Page.navigate', { url: `${BASE_URL}/app/chat` });
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 15000;
    const tick = () => {
      if (document.body?.innerText.includes('Customer 0')) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Chat list did not load: ' + document.body.innerText.slice(0, 300)));
      setTimeout(tick, 50);
    };
    tick();
  })`);

  if (process.argv.includes('--filtered-pagination') || stalePaginationAudit) {
    await evaluate(`(() => {
      const search = document.querySelector('input[type="search"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, 'Customer 1000');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 10000;
      const tick = () => {
        const button = [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === '加载更多');
        if (button && !document.querySelector('[data-chat-row-key]')) {
          button.click();
          return resolve(true);
        }
        if (Date.now() > deadline) return reject(new Error('No load-more control for an empty filtered page'));
        setTimeout(tick, 30);
      };
      tick();
    })`);
    if (stalePaginationAudit) {
      await evaluate(`new Promise((resolve, reject) => {
        const deadline = Date.now() + 10000;
        const tick = () => {
          const button = [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === '刷新列表');
          if (button && document.body.innerText.includes('分页期间会话列表已变化')) {
            button.click();
            return resolve(true);
          }
          if (Date.now() > deadline) return reject(new Error('Stale cursor did not offer a refresh'));
          setTimeout(tick, 30);
        };
        tick();
      })`);
      await evaluate(`new Promise((resolve, reject) => {
        const deadline = Date.now() + 10000;
        const tick = () => {
          const button = [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === '加载更多');
          if (button && !button.disabled) { button.click(); return resolve(true); }
          if (Date.now() > deadline) return reject(new Error('Fresh cursor not available'));
          setTimeout(tick, 30);
        };
        tick();
      })`);
    }
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 10000;
      const tick = () => {
        if (document.querySelector('[data-chat-row-key="acc-ig-1:conv-1000"]')) return resolve(true);
        if (Date.now() > deadline) return reject(new Error('Filtered match on the next page is unreachable'));
        setTimeout(tick, 30);
      };
      tick();
    })`);
    assert.equal(inboxPageRequests.filter(({ cursor }) => cursor === 'page-2').length, 1);
    if (stalePaginationAudit) assert.equal(inboxPageRequests.filter(({ cursor }) => cursor === 'page-2-fresh').length, 1);
    console.log(stalePaginationAudit ? 'Chat stale pagination: explicitly refreshed and fetched the new cursor.' : 'Chat filtered pagination: no match on first page, load more reaches the older match.');
    break audit;
  }
  if (process.argv.includes('--composer-layout')) {
    await evaluate("document.querySelector('[data-chat-row-key=\"acc-ig-1:conv-0\"]').click()");
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 10000;
      const tick = () => {
        if (document.querySelector('.cx-composer-plain textarea')) return resolve(true);
        if (Date.now() > deadline) return reject(new Error('Plain composer missing'));
        setTimeout(tick, 30);
      };
      tick();
    })`);
    for (const width of [1440, 1024, 390]) {
      for (const dark of [false, true]) {
        await call('Emulation.setDeviceMetricsOverride', {width,height:844,deviceScaleFactor:1,mobile:false});
        await evaluate(`document.documentElement.classList.toggle('dark', ${dark})`);
        await wait(150);
        const geometry = await evaluate(`(() => {
          const box = document.querySelector('.cx-composer-plain');
          const input = box.querySelector('textarea');
          const send = box.querySelector('button[type=submit]');
          const rect = box.getBoundingClientRect(), field = input.getBoundingClientRect(), button = send.getBoundingClientRect();
          const style = getComputedStyle(input);
          return {height:rect.height,border:style.borderTopWidth,resize:style.resize,
            fieldHeight:field.height,bottomGap:rect.bottom-button.bottom,rightGap:rect.right-button.right,
            buttonHeight:button.height,overlap:field.bottom-button.top,overflow:document.documentElement.scrollWidth>innerWidth,
            disabled:send.disabled};
        })()`);
        assert.equal(geometry.border,'0px');
        assert.equal(geometry.resize,'none');
        assert.ok(geometry.fieldHeight >= 40 && geometry.height <= 128, JSON.stringify(geometry));
        assert.ok(geometry.bottomGap >= 7 && geometry.bottomGap <= 14, JSON.stringify(geometry));
        assert.ok(geometry.rightGap >= 7 && geometry.rightGap <= 14, JSON.stringify(geometry));
        assert.ok(geometry.overlap <= 1 && !geometry.overflow && geometry.disabled, JSON.stringify(geometry));
        console.log(JSON.stringify({width,dark,...geometry}));
      }
    }
    await evaluate(`(() => {
      const ta = document.querySelector('.cx-composer-plain textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(ta, 'Draft fixture');
      ta.dispatchEvent(new Event('input',{bubbles:true}));
    })()`);
    await wait(50);
    assert.equal(await evaluate("document.querySelector('.cx-composer-plain button[type=submit]').disabled"),false);
    assert.equal(chatReplyRequests.length,0);
    break audit;
  }
  if (process.argv.includes('--time-format-projection')) {
    const counts = await evaluate(`(async () => {
      const { chatTime } = await import('/src/lib/chat-time.ts');
      const { getDateTimePreferences, setDateTimePreferences } = await import('/src/lib/datetime/clock.ts');
      const original = Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, 'format');
      const oldPrefs = getDateTimePreferences();
      let reads = 0;
      Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', {
        ...original,
        get() { reads++; return original.get.call(this); }
      });
      try {
        // Equivalent to the old eager mapper: every loaded conversation.
        const timestamps = ${JSON.stringify(bulk1000.map(({ updatedAt }) => updatedAt))};
        for (const timestamp of timestamps) chatTime({ sentAt: timestamp });
        const eagerReads = reads;
        reads = 0;
        const mounted = document.querySelectorAll('[data-chat-row-key]').length;
        const timeZone = oldPrefs.timeZone === 'America/Los_Angeles' ? 'UTC' : 'America/Los_Angeles';
        setDateTimePreferences({ timeZone });
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const actualReads = reads;
        const mountedAfter = document.querySelectorAll('[data-chat-row-key]').length;
        const firstLabel = document.querySelector('.cx-row-time')?.textContent;
        return { eagerReads, actualReads, mounted, mountedAfter, firstLabel };
      } finally {
        Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', original);
        setDateTimePreferences(oldPrefs);
      }
    })()`);
    assert.equal(counts.mounted, counts.mountedAfter, 'Changing display preferences must preserve visible row count');
    assert.ok(counts.firstLabel, 'Live row still shows a date');
    assert.ok(counts.actualReads < counts.eagerReads / 4, 'Do not eagerly format 1,000 rows on preference changes');
    console.log(JSON.stringify(counts));
    break audit;
  }

  // 1. Default view must NOT open any conversation and must NOT fetch message history!
  const hasBackOnDefault = await evaluate(`Boolean(document.querySelector('[data-chat-back]'))`);
  assert.equal(hasBackOnDefault, false, 'Default Chat entry must show list, not open a conversation');
  assert.equal(messageHistoryRequests.length, 0, 'Default Chat entry must not fetch conversation history');
  assert.equal(await evaluate(`document.querySelectorAll('.cx-main-header button[aria-label="单列"], .cx-main-header button[aria-label="双列"]').length`), 2, 'Chat list needs both layout controls');
  assert.ok(await evaluate(`(async () => {
    const list = document.querySelector('.cx-list-scroll');
    const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (getComputedStyle(list).maskImage !== 'none') return false;
    list.scrollTop = 40;
    await nextFrame();
    const mask = getComputedStyle(list).maskImage;
    if (list.scrollTop <= 0 || !mask.includes('linear-gradient') || !mask.includes('rgba(0, 0, 0, 0)')) return false;
    list.scrollTop = 0;
    await nextFrame();
    return getComputedStyle(list).maskImage === 'none';
  })()`), 'Chat should share the top content fade only after scrolling');


  // 2. 1,000 conversations must be virtualized (bounded DOM rows)
  const domRowCount1000 = await evaluate(`document.querySelectorAll('[data-index]').length`);
  assert.ok(domRowCount1000 > 0 && domRowCount1000 < 100, 'Expected bounded DOM rows for 1,000 chats, got ' + domRowCount1000);

  // 3. Conversation header must match the 40px workspace toolbar geometry.
  const listLayout = `(() => {
    const sidebar = document.querySelector('.workspace-split-sidebar');
    const pane = document.querySelector('.cx-detail').getBoundingClientRect();
    const heading = document.querySelector('.cx-main-header').getBoundingClientRect();
    const row = document.querySelector('.cx-row').getBoundingClientRect();
    const refresh = document.querySelector('[aria-label="刷新会话"]').getBoundingClientRect();
    return {
      sidebarWidth: sidebar ? Math.round(sidebar.getBoundingClientRect().width) : 0,
      headingInset: Math.round(heading.top - pane.top),
      headingHeight: Math.round(heading.height),
      rowGap: Math.round(row.top - heading.bottom),
      firstRowStart: Math.round(row.top - pane.top),
      refreshHeight: Math.round(refresh.height),
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
    };
  })()`;
  const assertListGeometry = ({ sidebarWidth, ...metrics }, headingInset) => {
    assert.ok(sidebarWidth >= 240 && sidebarWidth <= 420 || headingInset === 8, 'Sidebar width out of bounds: ' + sidebarWidth);
    assert.deepEqual(metrics, {
      headingInset: 0,
      headingHeight: 40,
      rowGap: 8,
      firstRowStart: 48,
      refreshHeight: 28,
      overflowX: false,
    });
  };
  const layoutMetrics = await evaluate(listLayout);
  assertListGeometry(layoutMetrics, 14);

  assert.deepEqual(await evaluate(`(() => {
    const row = document.querySelector('.cx-row');
    const avatar = row.querySelector('[data-slot="avatar"]');
    const avatarRect = avatar.getBoundingClientRect();
    return { size: avatar.dataset.size, diameter: Math.round(avatarRect.width), fitsRow: avatarRect.height < row.getBoundingClientRect().height };
  })()`), { size: 'lg', diameter: 44, fitsRow: true }, 'Conversation list uses the larger shared avatar without expanding row geometry');

  assert.equal(await evaluate(`(() => {
    const row = document.querySelector('.cx-row');
    const logo = row.querySelector('img.cx-channel-icon');
    const title = getComputedStyle(row.querySelector('.cx-row-head strong'));
    const preview = getComputedStyle(row.querySelector('.cx-row-preview'));
    const account = row.querySelector('.cx-row-via');
    const badge = row.querySelector('.cx-channel-badge');
    return logo && badge.getBoundingClientRect().width === 16 &&
      logo.getBoundingClientRect().width > 16 && getComputedStyle(badge).overflow === 'hidden' &&
      logo.complete && logo.naturalWidth > 0 &&
      title.fontSize === '14px' && preview.fontSize === '14px' &&
      (!account || (getComputedStyle(account).fontSize === '12px' && getComputedStyle(account).color !== title.color));
  })()`), true, 'Conversation rows show colored social logos and mail-equivalent text hierarchy');

  assert.equal(await evaluate(`(() => {
    const count = document.querySelector('nav[aria-label="会话分类"] .workspace-nav-count');
    return count && getComputedStyle(count).borderStyle === 'solid' && parseFloat(getComputedStyle(count).borderWidth) > 0;
  })()`), true, 'Conversation unread counter uses the shared outlined navigation badge');

  assert.equal(await evaluate(`(() => {
    const rows = [...document.querySelectorAll('.cx-row')];
    const row = rows[1];
    const style = getComputedStyle(row);
    const divider = getComputedStyle(row, '::before');
    const textStart = row.querySelector('.cx-row-body').getBoundingClientRect().left - row.getBoundingClientRect().left;
    return style.borderBottomWidth === '0px' && parseFloat(style.borderRadius) > 0 &&
      divider.height === '1px' && divider.borderRadius === '0px' && divider.content !== 'none' &&
      Math.abs(parseFloat(divider.left) - textStart) < 1;
  })()`), true, 'Conversation dividers must align with the text column without removing rounded row states');

  if (screenshotDir) {
    const shot = await call('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(screenshotDir, 'chat-list-desktop.png'), Buffer.from(shot.data, 'base64'));
  }

  // 4. Filter by search, click Customer 0 -> verify history loads -> type draft -> Esc returns -> search preserved!
  await evaluate(`(() => {
    const search = document.querySelector('input[type="search"]');
    if (!search) throw new Error('Search input missing');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(search, 'Customer 0');
    search.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await wait(80);
  await evaluate(`(() => {
    const row = document.querySelector('[data-chat-row-key="acc-ig-1:conv-0"]');
    if (!row) throw new Error('Customer 0 row missing');
    row.click();
  })()`);
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 8000;
    const tick = () => {
      if (document.body.innerText.includes('Hello from conv-0') && document.querySelector('[data-chat-back]')) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Chat thread did not open'));
      setTimeout(tick, 50);
    };
    tick();
  })`);
  assert.equal(messageHistoryRequests.length, 1, 'Opening conversation must fetch its history once');
  await assertCenteredContent(evaluate, '.cx-thread');
  await assertCenteredContent(evaluate, '.cx-bottom');

  assert.equal(await evaluate(`(() => {
    const day = document.querySelector('.cx-day');
    return Boolean(day?.textContent?.trim() &&
      getComputedStyle(day).justifyContent === 'center' &&
      getComputedStyle(day, '::before').content === 'none' &&
      getComputedStyle(day, '::after').content === 'none' &&
      getComputedStyle(day.querySelector('span')).borderTopWidth === '0px');
  })()`), true, 'Chat date heading must display only a centered date, without lines or a pill outline');

  if (screenshotDir) {
    const shot = await call('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(screenshotDir, 'chat-detail-desktop.png'), Buffer.from(shot.data, 'base64'));
  }

  // Type draft, then click Back and verify search preserved + draft preserved on re-open
  await evaluate(`(() => {
    const ta = document.querySelector('textarea');
    if (!ta) throw new Error('Reply textarea missing');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, 'Draft preserved test');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await wait(50);
  await evaluate(`document.querySelector('[data-chat-back]')?.click()`);
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const tick = () => {
      if (!document.querySelector('[data-chat-back]') && document.querySelector('[data-chat-row-key="acc-ig-1:conv-0"]')) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Did not return to list'));
      setTimeout(tick, 30);
    };
    tick();
  })`);
  const preservedSearch = await evaluate(`document.querySelector('input[type="search"]')?.value`);
  assert.equal(preservedSearch, 'Customer 0', 'Search query must be preserved after returning from detail');

  // Re-open via browser forward or click and verify draft preserved
  await evaluate(`document.querySelector('[data-chat-row-key="acc-ig-1:conv-0"]')?.click()`);
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const tick = () => {
      const ta = document.querySelector('textarea');
      if (ta && ta.value === 'Draft preserved test') return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Draft was lost across list/detail switch'));
      setTimeout(tick, 30);
    };
    tick();
  })`);

  // Test browser Back button
  await evaluate(`window.history.back()`);
  await evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const tick = () => {
      if (!document.querySelector('[data-chat-back]')) return resolve(true);
      if (Date.now() > deadline) return reject(new Error('Browser back did not return to list'));
      setTimeout(tick, 30);
    };
    tick();
  })`);

  assert.equal(messageHistoryRequests.length, 1, 'Warm reopen must not read the head again');
  const setSearch = (value) => evaluate(`(() => {
    const input = document.querySelector('input[type="search"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const waitFor = (expression) => evaluate(`new Promise((resolve, reject) => {
    const deadline = performance.now() + 5000;
    const tick = () => {
      if ((${expression})) return resolve(true);
      if (performance.now() > deadline) return reject(new Error("Chat expectation timed out: " + JSON.stringify({rows:[...document.querySelectorAll("[data-chat-history-key]")].map(x=>x.dataset.chatHistoryKey), body:document.querySelector(".cx-thread")?.innerText.slice(0,200), scroll:document.querySelector(".cx-thread-viewport")?.scrollTop})));
      requestAnimationFrame(tick);
    };
    tick();
  })`);
  await setSearch('Customer 1');
  await waitFor("document.querySelector('[data-chat-row-key=\"acc-ig-1:conv-1\"]')");
  await evaluate(`document.querySelector('[data-chat-row-key="acc-ig-1:conv-1"]').click()`);
  await waitFor(`(() => {
    const latest = document.querySelector('[data-chat-history-key="long-137"]');
    return latest && latest.getBoundingClientRect().top < document.querySelector('.cx-thread-viewport').getBoundingClientRect().bottom;
  })()`);
  const composerResult = await evaluate(`(() => {
    const textarea = document.querySelector('textarea');
    const latest = document.querySelector('[data-chat-history-key="long-137"]');
    const viewport = document.querySelector('.cx-thread-viewport');
    const initialScroll = viewport.scrollTop;
    textarea.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(textarea, 'Typing');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    return new Promise((resolve) => requestAnimationFrame(() => resolve({
      retained: latest === document.querySelector('[data-chat-history-key="long-137"]'),
      focus: document.activeElement === textarea,
      distance: Math.abs(initialScroll - viewport.scrollTop),
      mounted: document.querySelectorAll('[data-chat-history-key]').length,
    })));
  })()`);
  assert.ok(composerResult.mounted > 0 && composerResult.mounted < 35, 'History DOM must be bounded');
  assert.ok(composerResult.retained && composerResult.focus && composerResult.distance <= 1, 'Typing must preserve focus, scroll and rendered history identity');
  await evaluate(`document.querySelector('.cx-thread-viewport').scrollTop = 0`);
  await waitFor(`document.querySelector('[data-chat-history-key="long-18"]')`);
  const oldAnchorTop = await evaluate(`document.querySelector('[data-chat-history-key="long-18"]').getBoundingClientRect().top`);
  await evaluate(`[...document.querySelectorAll('.cx-thread button')].find(button => button.textContent.includes('加载更早消息')).click()`);
  await waitFor(`!document.querySelector('[data-chat-history-controls] button')`);
  const anchor = await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
    const matches = document.querySelectorAll('[data-chat-history-key="long-18"]');
    resolve({ count: matches.length, top: matches[0]?.getBoundingClientRect().top,
      authoritative: matches[0]?.textContent.includes('History fixture 18') });
  })))`);
  assert.equal(anchor.count, 1, 'Prepend must keep its previous viewport anchor and deduplicate IDs');
  assert.ok(anchor.authoritative, 'A duplicate on an older page must not overwrite the current head record');
  assert.ok(Math.abs(anchor.top - oldAnchorTop) <= 8, 'Prepend must not jump: '+JSON.stringify({oldAnchorTop,anchor}));
  const historyFindInput = 'input[aria-label="查找已加载消息正文"]';
  const setMessageFind = (value) => evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(historyFindInput)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const pressFindKey = (key, shiftKey = false) => evaluate(`document.querySelector(${JSON.stringify(historyFindInput)}).dispatchEvent(new KeyboardEvent('keydown', {key:${JSON.stringify(key)}, shiftKey:${shiftKey}, bubbles:true, cancelable:true}))`);
  const activeHistoryMatchVisible = (key) => `(() => {
    const target = document.querySelector('[data-chat-search-active="true"]');
    const view = document.querySelector('.cx-thread-viewport');
    if (!target || target.closest('[data-chat-history-key]')?.dataset.chatHistoryKey !== ${JSON.stringify(key)}) return false;
    return target.getBoundingClientRect().bottom > view.getBoundingClientRect().top && target.getBoundingClientRect().top < view.getBoundingClientRect().bottom;
  })()`;
  const beforeFind = messageHistoryRequests.length;
  await evaluate(`document.querySelector('button[aria-label="查找已加载消息"]').click()`);
  await waitFor(`document.querySelector(${JSON.stringify(historyFindInput)})`);
  await setMessageFind('History 13');
  await waitFor(`document.querySelector('[aria-label="已加载消息匹配情况"]')?.textContent === '已加载消息无匹配'`);
  await setMessageFind('History fixture 13');
  await waitFor(activeHistoryMatchVisible('long-13'));
  await pressFindKey('Enter');
  await waitFor(activeHistoryMatchVisible('long-130'));
  await pressFindKey('Enter', true);
  await waitFor(activeHistoryMatchVisible('long-13'));
  assert.equal(messageHistoryRequests.length, beforeFind, 'Loaded-only message find must never request provider history');
  await pressFindKey('Escape');
  await waitFor(`!document.querySelector(${JSON.stringify(historyFindInput)})`);
  assert.ok(await evaluate(`!!document.querySelector('[data-chat-back]') && !document.querySelector('[data-chat-search-active="true"]')`), 'Escape closes only the find bar');
  // Leave the find bar open before switching conversations to prove its state is scoped.
  await evaluate(`document.querySelector('button[aria-label="查找已加载消息"]').click()`);
  await setMessageFind('History fixture 13');
  await waitFor(activeHistoryMatchVisible('long-13'));
  const beforeWarm = messageHistoryRequests.length;
  await evaluate(`document.querySelector('[data-chat-back]').click()`);
  await setSearch('Customer 0');
  await waitFor("document.querySelector('[data-chat-row-key=\"acc-ig-1:conv-0\"]')");
  await evaluate(`document.querySelector('[data-chat-row-key="acc-ig-1:conv-0"]').click()`);
  await waitFor("document.body.innerText.includes('Hello from conv-0')");
  assert.ok(!(await evaluate(`Boolean(document.querySelector(${JSON.stringify(historyFindInput)}))`)), 'Find term must not cross conversation identity');
  await evaluate(`document.querySelector('button[aria-label="查找已加载消息"]').click()`);
  await setMessageFind('Hello from conv-0');
  await waitFor(`document.querySelector('[data-chat-search-active="true"]')?.textContent.includes('Hello from conv-0')`);
  await pressFindKey('Escape');
  await waitFor(`!document.querySelector(${JSON.stringify(historyFindInput)})`);
  assert.equal(messageHistoryRequests.length, beforeWarm, 'A/B/A must use scoped history without a second read');
  await evaluate(`document.querySelector('[data-chat-back]').click()`);

  // Keep navigating within one inbox across the eight-second polling interval.
  const beforeStatus = statusReads;
  const beforePages = inboxPageRequests.length;
  changeToken = '2:0';
  bulk1000[0].preview = 'New webhook preview';
  for (let i = 0; i < 3; i++) {
    await waitFor(`!!document.querySelector('[data-chat-row-key="acc-ig-1:conv-0"]')`);
    await evaluate(`document.querySelector('[data-chat-row-key="acc-ig-1:conv-0"]').click()`);
    await waitFor(`!!document.querySelector('[data-chat-back]')`);
    await wait(1700);
    await evaluate(`document.querySelector('[data-chat-back]').click()`);
    await wait(1700);
  }
  assert.ok(statusReads > beforeStatus, 'Opening conversations must not postpone webhook polling');
  assert.equal(inboxPageRequests.length, beforePages + 1, 'A changed token should refresh the inbox once');
  assert.ok(await evaluate(`document.body.innerText.includes('New webhook preview')`));

  // Inactive cached conversations are stale after a webhook, not dropped.
  const beforeWebhookReopen = messageHistoryRequests.length;
  await setSearch('Customer 1');
  await waitFor("document.querySelector('[data-chat-row-key=\"acc-ig-1:conv-1\"]')");
  await evaluate(`document.querySelector('[data-chat-row-key="acc-ig-1:conv-1"]').click()`);
  await waitFor(`document.querySelector('[data-chat-history-key="long-138"]')`);
  assert.equal(messageHistoryRequests.length, beforeWebhookReopen + 1, 'Webhook invalidation must revalidate inactive history once on reopen');
  assert.equal(messageHistoryRequests.at(-1)?.cursor, undefined, 'Revalidation must not restart the older-page chain');
  await evaluate(`document.querySelector('.cx-thread-viewport').scrollTop = 0`);
  await waitFor(`document.querySelector('[data-chat-history-key="long-0"]')`);
  assert.ok(!(await evaluate(`Boolean(document.querySelector('[data-chat-history-controls] button'))`)), 'Revalidation must preserve the exhausted older cursor');
  await evaluate(`document.querySelector('[data-chat-back]').click()`);

  // Test mobile viewport (390x844) & dark theme no overflow
  await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await evaluate(`document.documentElement.classList.add('dark')`);
  await wait(100);
  const mobileOverflow = await evaluate(`document.documentElement.scrollWidth > window.innerWidth`);
  assert.equal(mobileOverflow, false, 'Mobile dark chat list must not overflow horizontally');
  const mobileLayoutMetrics = await evaluate(listLayout);
  assertListGeometry(mobileLayoutMetrics, 8);
  await waitFor("document.querySelector('[data-chat-row-key=\"acc-ig-1:conv-1\"]')");
  await evaluate(`document.querySelector('[data-chat-row-key="acc-ig-1:conv-1"]').click()`);
  await waitFor(`document.querySelector('button[aria-label="查找已加载消息"]')`);
  await evaluate(`document.querySelector('button[aria-label="查找已加载消息"]').click()`);
  await setMessageFind('History fixture 13');
  await waitFor(activeHistoryMatchVisible('long-13'));
  const mobileFindFits = await evaluate(`(() => {
    const detail = document.querySelector('.cx-detail');
    const inputs = [...detail.querySelectorAll('input[aria-label="查找已加载消息正文"], button[aria-label$="匹配消息"], button[aria-label="关闭消息查找"]')];
    return inputs.length === 4 && inputs.every(node => {
      const box = node.getBoundingClientRect(), pane = detail.getBoundingClientRect();
      return box.width > 0 && box.left >= pane.left - 1 && box.right <= pane.right + 1;
    }) && document.documentElement.scrollWidth <= window.innerWidth;
  })()`);
  assert.equal(mobileFindFits, true, 'Mobile dark message find must remain inside the reading pane');
  if (screenshotDir) {
    const shot = await call('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(screenshotDir, 'chat-message-find-mobile.png'), Buffer.from(shot.data, 'base64'));
  }

  console.log(JSON.stringify({
    ok: true,
    domRowCount1000,
    sidebarWidth: layoutMetrics.sidebarWidth,
    listLayout: { desktop: layoutMetrics, mobile: mobileLayoutMetrics },
    inboxPageRequests: inboxPageRequests.length,
    messageHistoryRequests: messageHistoryRequests.length,
    mobileOverflow,
  }));
} finally {
  try { await browser?.close(); } finally { vite?.kill('SIGKILL'); }
}
process.exit(0);
