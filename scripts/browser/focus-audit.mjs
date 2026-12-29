import { startIsolatedChromium } from './isolated-chromium.mjs';
import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { toolPaths, workspacePaths } from '../../app/contracts/navigation/page-paths.mjs';

// Optional Chromium regression. All application API requests are blocked.
const origin = new URL(process.env.GETRICH_PREVIEW_URL || 'http://localhost:4178');
assert.ok(['localhost', '127.0.0.1'].includes(origin.hostname), 'Use an isolated loopback preview');
const theme = process.env.GETRICH_FOCUS_THEME === 'dark' ? 'dark' : 'light';
let browser;
audit: try {
  browser = await startIsolatedChromium({ prefix: 'getrich-hmr-chrome-' });
  const ws = browser.socket;
  let id = 0,
    hmr;
  ws.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.method === 'Runtime.exceptionThrown')
      console.log(msg.params.exceptionDetails.exception?.description);
    if (msg.method === 'Network.webSocketFrameReceived')
      console.log('hmr', msg.params.response.payloadData.slice(0, 220));
    if (msg.method === 'Network.webSocketHandshakeResponseReceived')
      console.log('websocket', msg.params.response.status);
    if (msg.method === 'Network.webSocketFrameError')
      console.log('ws error', msg.params.errorMessage);
    if (msg.method === 'Network.webSocketCreated' && msg.params.url.includes('__getrich_hmr'))
      hmr = msg.params.url;
  });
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
  await call('Runtime.enable');
  const mailListInsetsAudit = process.argv.includes('--mail-list-insets');
  const chatLoadingAudit = process.argv.includes('--chat-loading-only');
  const accountMenuAudit = process.argv.includes('--account-menu-only');
  const rawMimeAudit = process.argv.includes('--mail-raw-mime');
  const blockSenderAudit = process.argv.includes('--mail-block-sender');
  const rowContextAudit = process.argv.includes('--mail-row-context');
  const mutationAudit = process.argv.includes('--mail-mutation-async');
  const sendAudit = process.argv.includes('--mail-send-queue');
  const sendHistoryAudit = process.argv.includes('--mail-send-history');
  const readStateAudit = process.argv.includes('--mail-read-state');
  const readErrorWidthAudit = process.argv.includes('--mail-read-error-width');
  let inboxReadInvalid = readErrorWidthAudit;
  let readAuditState;
  const localRefreshAudit = readErrorWidthAudit || mutationAudit || readStateAudit || rawMimeAudit || blockSenderAudit || rowContextAudit || sendAudit || sendHistoryAudit || process.argv.includes('--mail-local-refresh');
  const rawFixture = (id) => id === 'c'.repeat(64)
    ? 'From: newer@example.test\r\nDate: Mon, 14 Dec 2026 02:00:00 GMT\r\nMessage-ID: <newest@example.test>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=browser-test\r\n\r\n--browser-test\r\nContent-Disposition: attachment; filename="proof.bin"\r\n\r\noriginal attachment\r\n--browser-test--\r\n'
    : 'MIME-Version: 1.0\r\nContent-Type: text/plain\r\n\r\nolder raw source\r\n';
  const rawCalls = [];
  let rawFailure = false;
  await call('Network.setBlockedURLs', { urls: localRefreshAudit ? ['https://*/*'] : [new URL('/api/*', origin).href, 'https://*/*'] });
  let detailReads = 0, revision = 0;
  let senderUnavailable = false;
  const fixtureRecipient = { email: 'to-only@example.test', name: '只是收件人' };
  const mailWrites = [];
  let rowArchived = false;
  const mutationJobs = new Map();
  const notificationOffers = [];
  const notificationClaims = [];
  const mutationPosts = [];
  const mutationRows = new Map();
  let releaseMutationPost;
  let failMutationCounts = false;
  let failedCountReads = 0;
  const mutationThread = '709e1111-0000-4000-8000-000000000001';
  const mutationSecond = '709e1111-0000-4000-8000-000000000002';
  const fixturePreferences = {
    mailRemoteImagesEnabled: false, mailRemoteImagesMode: 'manual', mailOpenTrackingEnabled: false,
    mailBlockTrackersEnabled: true, mailNotificationsEnabled: false, mailNotificationScope: 'all',
    mailNotificationPreview: true, mailNotificationSound: false, quietHoursEnabled: false,
    quietHoursStart: '22:00', quietHoursEnd: '08:00', browserNotificationsEnabled: false,
    mailDefaultSendAccount: 'primary', mailDefaultReplyMode: 'reply', mailUndoSendSeconds: 5,
    mailAutoArchiveOnSend: true, mailBlockedSenders: [fixtureRecipient],
  };
  let releaseInbox, releaseDetail, releaseSend;
  const sentPayloads = [];
  const sendJobs = new Map();
  const sendUploads = [];
  const sendSubmissions = [];
  const historyEvents = [];
  const historyJob = '709e7777-0000-4000-8000-000000000002';
  let historyCancelled = false;
  let historyBounce = false;
  if (chatLoadingAudit) {
    await call('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const pending = { inbox: [], messages: [] };
        const account = { id: 'fixture', channel: 'instagram', label: '测试账号' };
        const preview = { id: 'thread', accountId: account.id, channel: account.channel,
          name: '测试访客', preview: '测试摘要', updatedAt: '2026-12-16T07:00:00Z',
          archived: false, unread: false };
        const data = {
          inbox: { accounts: [account], conversations: [preview], failedAccountIds: [], truncated: false, webhookChangeToken:'1:0' },
          messages: { messages: [{ id: 'message', text: '测试历史消息', outgoing: false, sentAt: preview.updatedAt }], nextCursor:null }
        };
        localStorage.setItem('fcj-account-profile:dialog-test@example.test', '{"dataSource":"live"}');
        window.chatFixture = {
          pending, release(kind, result) {
            const payload = result === 'failed' ? { error: 'provider_limit' }
              : result === 'empty' ? { ...data[kind], conversations: [] } : data[kind];
            pending[kind].shift()(Response.json(payload, { status: result === 'failed' ? 429 : 200 }));
          }
        };
        const browserFetch = window.fetch;
        window.fetch = (input, options) => {
          const path = new URL(input instanceof Request ? input.url : input, location.origin).pathname;
          if (path === '/api/account/session') return Promise.resolve(Response.json({ email: 'dialog-test@example.test', isSuperAdmin: true }));
          if (path === '/api/account/chat/connections') return Promise.resolve(Response.json({error:'not_found'},{status:404}));
          if (path === '/api/account/chat/inbox/webhook-status') return Promise.resolve(Response.json({configured:true,changeToken:'1:0'}));
          const kind = path === '/api/account/chat/inbox/page' ? 'inbox'
            : path === '/api/account/chat/inbox/messages' ? 'messages' : null;
          return kind ? new Promise((resolve) => pending[kind].push(resolve)) : browserFetch(input, options);
        };
      })();`,
    });
  } else if (localRefreshAudit) {
    await call('Fetch.enable', { patterns: [{ urlPattern: new URL('/api/*', origin).href }] });
    const mailbox = 'a'.repeat(64);
    const thread = '709e1111-0000-4000-8000-000000000001';
    const base = '/api/mail/';
    if (mutationAudit) {
      mutationRows.set(mailbox, new Map([[mutationThread, { id: mutationThread, folder: 'inbox', unread: true, starred: false }], [mutationSecond, { id: mutationSecond, folder: 'inbox', unread: true, starred: false }]]));
      mutationRows.set('e'.repeat(64), new Map([[mutationThread, { id: mutationThread, folder: 'inbox', unread: true, starred: false }]]));
    }
    let fixtureUnread = true;
    let refuseUnread = false;
    let deferNextReadThread = true;
    const unreadRequests = [];
    readAuditState = {
      unreadRequests, reject: () => { refuseUnread = true; },
      accept: () => { refuseUnread = false; },
      defer: () => { deferNextReadThread = true; },
    };
    const sender = [{ name: '测试联系人', email: 'friend@example.test' }];
    const original = { id: 'b'.repeat(64), from: sender, to: [], cc: [], replyTo: [],
      subject: '本地已保存线程', snippet: '本地旧邮件正文', timestamp: 1781999999,
      body: '<p>本地旧邮件正文</p>', bodyMissing: false, truncated: false, files: [], inlineIds: [], attachments: [] };
    ws.addEventListener('message', async ({ data }) => {
      const event = JSON.parse(data);
      if (event.method !== 'Fetch.requestPaused') return;
      const { requestId, request } = event.params;
      const path = new URL(request.url).pathname;
      const send = (response, status = 200) => call('Fetch.fulfillRequest', {
        requestId, responseCode: status, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
        body: Buffer.from(JSON.stringify(response)).toString('base64'),
      }).catch((error) => {
        // Closing the menu or switching routes aborts outstanding fixture reads.
        if ((!mutationAudit && !blockSenderAudit && !rowContextAudit && !sendAudit && !sendHistoryAudit && !readStateAudit) || error.message !== 'Invalid InterceptionId.') throw error;
      });
      if (sendHistoryAudit && path === base + 'send-history') {
        const selected = new URL(request.url).searchParams.get('account');
        historyEvents.push(['GET', selected]);
        const stamp = new Date().toISOString();
        const common = { submittedAt: stamp, updatedAt: stamp };
        const rows = selected === mailbox ? [
          { ...common, jobId: historyJob, state: historyCancelled ? 'cancelled' : 'pending',
            ...(historyCancelled ? {} : { undoUntil: new Date(Date.now() + 30_000).toISOString() }) },
          { ...common, jobId: '709e7777-0000-4000-8000-000000000003', state: 'sent',
            sentCopyConfirmedAt: stamp,
            ...(historyBounce ? { deliveryFailure: { smtpCode: 550, reportedAt: stamp } } : {}) },
          { ...common, jobId: '709e7777-0000-4000-8000-000000000004', state: 'sent' },
          { ...common, jobId: '709e7777-0000-4000-8000-000000000005', state: 'failed' },
        ] : [];
        return void await send({ items: rows, truncated: false });
      }
      if (sendHistoryAudit && path === base + 'send/' + historyJob + '/cancel' && request.method === 'POST') {
        historyEvents.push(['POST', 'cancel']);
        historyCancelled = true;
        return void await send({ jobId: historyJob, state: 'cancelled', cancelled: true });
      }
      if (sendHistoryAudit && path === base + 'send') {
        assert.fail('Reading cross-device history must never submit mail');
      }
      // These read-only POSTs must not count as mail writes.
      if (path === '/api/account/notifications/wait' && request.method === 'POST')
        return void await send({ event: notificationOffers.shift() ?? null });
      if (path === '/api/account/notifications/claim' && request.method === 'POST') {
        const claim = JSON.parse(request.postData);
        notificationClaims.push(claim);
        return void await send({ accepted: claim.accept });
      }
      if (path === '/api/account/tasks/links/lookup' && request.method === 'POST')
        return void await send({ items: [] });
      if (blockSenderAudit && request.method !== 'GET') {
        mailWrites.push(path);
        if (path === '/api/account/mail-preferences' && request.method === 'PATCH') {
          Object.assign(fixturePreferences, JSON.parse(request.postData));
          return void await send(fixturePreferences);
        }
      }
      if (readStateAudit && request.method === 'POST' && path === base + 'unread') {
        const payload = JSON.parse(request.postData);
        unreadRequests.push(payload.unread);
        if (refuseUnread) return void await send({error:'provider_unavailable'}, 503);
        fixtureUnread = payload.unread;
        return void await send({unread:fixtureUnread});
      }
      if (mutationAudit && request.method === 'POST' && ['archive','trash','unread','star','spam'].some(action => path === base + action)) {
        const account = new URL(request.url).searchParams.get('account');
        const action = path.slice(base.length);
        const payload = JSON.parse(request.postData);
        const row = mutationRows.get(account)?.get(payload.thread);
        assert.ok(row);
        mutationPosts.push({action, account, ...payload, async: new URL(request.url).searchParams.get('async')});
        if (action === 'archive') {
          row.folder = payload.restore ? 'inbox' : 'archive';
          return void await send({archived: !payload.restore});
        }
        assert.equal(new URL(request.url).searchParams.get('async'), 'true');
        const jobId = crypto.randomUUID();
        mutationJobs.set(jobId, {state: 'pending', row, action, payload});
        if (mutationPosts.length === 1) await new Promise(resolve => { releaseMutationPost = resolve; });
        const result = action === 'trash' ? payload.restore ? {restored:true} : {trashed:true}
          : action === 'unread' ? {unread:payload.unread} : action === 'star' ? {starred:payload.starred} : {spammed:true};
        return void await send({...result, mutationId:jobId});
      }
      if (mutationAudit && path === base + 'mutation-status') {
        const jobId = new URL(request.url).searchParams.get('jobId');
        const job = mutationJobs.get(jobId);
        assert.ok(job, 'status must reference a real receipt');
        return void await send({state:job.state, ...(job.state === 'failed' ? {errorCode:'mail_mutation_partial'} : {})});
      }
      if (rowContextAudit && request.method === 'POST' && path === base + 'archive') {
        mailWrites.push({ account: new URL(request.url).searchParams.get('account'), ...JSON.parse(request.postData) });
        rowArchived = true;
        return void await send({ archived: true });
      }
      if (sendAudit && path === base + 'drafts/attachments') {
        if (request.method === 'DELETE') return void await send({ deleted: true });
        if (request.method === 'POST') {
          const params = new URL(request.url).searchParams;
          const bytes = Buffer.from(request.postData);
          const ref = { id: crypto.randomUUID(), byteSize: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
          const filename = params.get('filename');
          sendUploads.push({ account: params.get('account'), filename, bytes, ref });
          return void await send({ ...ref, filename, authGeneration: 1, contentType: 'text/plain' });
        }
      }
      if (sendAudit && request.method === 'POST' && path === base + 'send') {
        const payload = { account: new URL(request.url).searchParams.get('account'), ...JSON.parse(request.postData) };
        const jobId = crypto.randomUUID();
        const due = Date.now() + (payload.subject === 'message A' ? 30_000 : 5_000);
        sendSubmissions.push(payload.requestKey);
        sendJobs.set(jobId, { jobId, payload, due, state: 'pending' });
        return void await send({ jobId, sent: false, state: 'pending', undoUntil: new Date(due).toISOString() });
      }
      if (sendAudit && path.startsWith(base + 'send/')) {
        const [ref, action] = path.slice((base + 'send/').length).split('/');
        const job = sendJobs.get(ref) ?? [...sendJobs.values()].find(({ payload }) => payload.requestKey === ref);
        if (!job) return void await send({ error: 'not_found' }, 404);
        if (request.method === 'POST' && action === 'cancel') {
          const cancelled = job.state === 'pending' && Date.now() < job.due;
          if (cancelled) job.state = 'cancelled';
          return void await send({ jobId: job.jobId, cancelled, state: job.state });
        }
        if (job.state === 'pending' && Date.now() >= job.due) {
          sentPayloads.push(job.payload);
          job.state = 'running';
          job.pending = new Promise((resolve) => { releaseSend = resolve; }).then(() => { job.state = 'sent'; });
        }
        if (job.state === 'running') await job.pending;
        return void await send({
          jobId: job.jobId, state: job.state,
          ...(job.state === 'pending' ? { undoUntil: new Date(job.due).toISOString() } : {}),
        });
      }
      if (sendAudit && request.method === 'POST' && path === '/api/account/logout') return void await send({});
      if (request.method !== 'GET') return void await send({ error: 'fixture_write_forbidden' }, 403);
      if (path === '/api/account/session') return void await send({ email: 'dialog-test@example.test', isSuperAdmin: false });
      if ((mutationAudit || sendHistoryAudit) && path === '/api/account/mail-preferences')
        return void await send({ ...fixturePreferences, mailNotificationsEnabled: true });
      if ((blockSenderAudit || sendAudit) && path === '/api/account/mail-preferences') return void await send(fixturePreferences);
      if (path === base + 'accounts') return void await send({ accounts: [
        { id: mailbox, email: 'fixture@example.test', provider: 'google', ...(mutationAudit || blockSenderAudit || rowContextAudit || sendAudit || readStateAudit ? { canWrite: true, aliases: ['alias@example.test'] } : {}), ...(sendAudit ? { signatureHtml: '<p>Signature A</p>' } : {}) },
        ...(sendAudit || mutationAudit || sendHistoryAudit ? [
          { id: 'e'.repeat(64), email: 'second@example.test', provider: 'google', canWrite: true, signatureHtml: '<p>Signature B</p>' },
          { id: 'f'.repeat(64), email: 'readonly@example.test', provider: 'google', canWrite: false },
        ] : []),
      ] });
      if (path === base + 'sync-status' || path === base + 'sync-status-batch') {
        const status = { enabled: true, state: 'complete', syncedCount: 3, totalCount: 3,
          lastCompletedAt: '2026-12-13T00:00:00.000Z', lastSyncedAt: new Date(Date.UTC(2026,11,13,1,revision)).toISOString() };
        return void await send(path.endsWith('-batch') ? {items:new URL(request.url).searchParams.get('accounts').split(',').map(account=>({outcome:'ok',account,status}))} : status);
      }
      if (path === base + 'inbox') {
        if (inboxReadInvalid) return void await send({ source: 'archive', nextCursor: null, threads: 'invalid-test-contract' });
        const view = new URL(request.url).searchParams.get('view') ?? 'inbox';
        if (mutationAudit) {
          const selected = new URL(request.url).searchParams.get('account');
          const rows = [...(mutationRows.get(selected)?.values() ?? [])]
            .filter(row => view === 'all' ? ['inbox','archive'].includes(row.folder)
              : view === 'starred' ? row.starred && ['inbox','archive'].includes(row.folder) : row.folder === view);
          return void await send({source:'archive',nextCursor:null,threads:rows.map(({folder,...row})=>({
            ...row, subject:row.id===mutationThread?'Fixture A':'Fixture B', participants:sender,
            snippet:'Fixture content',hasAttachments:false,timestamp:1781999999,count:1,
          }))});
        }
        if (rowContextAudit && (view === 'inbox' && rowArchived || view === 'archive' && !rowArchived))
          return void await send({ source: 'archive', nextCursor: null, threads: [] });
        // The workspace also prefetches other folders. Only the post-sync
        // request for the foreground folder should be blocked by this fixture.
        const updated = revision > 0 && view === 'inbox';
        if (updated && !releaseInbox) await new Promise((resolve) => { releaseInbox = resolve; });
        return void await send({ source: 'archive', nextCursor: null, threads: [{ id: thread,
          subject: updated ? '后台更新后的线程' : original.subject,
          participants: blockSenderAudit ? [fixtureRecipient] : sender, snippet: '已保存', unread: readStateAudit && fixtureUnread, starred: false, hasAttachments: false, timestamp: 1781999999, count: 1 }] });
      }
      if (readStateAudit && path === base + 'thread') {
        if (deferNextReadThread) {
          deferNextReadThread = false;
          await new Promise((resolve) => { releaseDetail = resolve; });
        }
        return void await send({
          source: 'archive', messages: [{ ...original, unread: fixtureUnread }], nextCursor: null,
        });
      }
      if (path === base + 'thread') {
        if (blockSenderAudit) {
          ++detailReads;
          const fromAlias = { ...original, id: 'c'.repeat(64), timestamp: original.timestamp + 2,
            from: [{ name: '我的别名', email: 'alias@example.test' }], to: [fixtureRecipient] };
          const ambiguous = { ...original, id: 'd'.repeat(64), timestamp: original.timestamp + 1,
            from: [...sender, fixtureRecipient] };
          await wait(150);
          return void await send({ nextCursor: null, source: 'archive',
            messages: senderUnavailable ? [fromAlias, ambiguous, original] : [fromAlias, original] });
        }
        if (++detailReads > 1 && !rawMimeAudit) await new Promise((resolve) => { releaseDetail = resolve; });
        return void await send({ source: 'archive', nextCursor: null,
          messages: detailReads === 1 && !rawMimeAudit ? [original] : [original, { ...original, id: 'c'.repeat(64),
            timestamp: 1782000000, snippet: '增量新增的邮件', body: '<p>增量新增的邮件</p>' }] });
      }
      if (path === base + 'raw-message') {
        const selected = new URL(request.url).searchParams.get('message');
        rawCalls.push(selected);
        if (rawFailure) return void await send({ error: 'raw_mime_unavailable' }, 409);
        return void await call('Fetch.fulfillRequest', {
          requestId, responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'application/octet-stream' },
            { name: 'X-GetRich-Mail-Source', value: selected === 'c'.repeat(64) ? 'message' : 'mime' }],
          body: Buffer.from(rawFixture(selected)).toString('base64'),
        });
      }
      if (path === base + 'thread-route') return void await send({ account: mailbox, thread: { id: thread, subject: original.subject, unread: readStateAudit && fixtureUnread, starred: false } });
      if (path === base + 'total-count') return void await send({ totalCount: 3 });
      if (mutationAudit && (path === base + 'unread-count' || path === base + 'sidebar-counts')) {
        if (failMutationCounts) { failedCountReads++; return void await send({error:'provider_unavailable'},503); }
        const selected = new URL(request.url).searchParams.get('account');
        const rows = [...(mutationRows.get(selected)?.values() ?? [])];
        const count = folder => rows.filter(row=>row.folder===folder && row.unread).length;
        return void await send(path.endsWith('unread-count') ? {unreadCount:count('inbox')} : {
          allCount:rows.filter(row=>['inbox','archive'].includes(row.folder)).length,importantCount:0,
          junkUnreadCount:count('junk'),trashUnreadCount:count('trash'),
        });
      }
      if (path === base + 'sidebar-counts') return void await send({allCount:1,importantCount:0,junkUnreadCount:0,trashUnreadCount:0});
      if (path === base + 'unread-count') return void await send({ unreadCount: 0 });
      return void await send({ error: 'not_found' }, 404);
    });
    await call('Page.addScriptToEvaluateOnNewDocument', {
      source: `Object.defineProperty(document, "visibilityState", { get: () => "visible" }); localStorage.setItem('fcj-account-profile:dialog-test@example.test', '{"dataSource":"live"}');`,
    });
  } else {
    // Strictly isolate the data plane while allowing the server-session bootstrap fixture.
    await call('Page.addScriptToEvaluateOnNewDocument', {
      source: `${process.argv.includes('--workspace-fonts-only') ? "performance.setResourceTimingBufferSize(10000); " : ""}${process.argv.includes('--workspace-fonts-only') || process.argv.includes('--chat-data-only') ? "if (!localStorage.getItem('fcj-account-profile:dialog-test@example.test')) " : ""}localStorage.setItem('fcj-account-profile:dialog-test@example.test', '{"dataSource":"sample"}');
        const browserFetch = window.fetch; window.fetch = (input, options) => {
        if (new URL(input instanceof Request ? input.url : input, location.origin).pathname === '/api/account/session') {
          const vaultwardenOrigin = ${process.argv.includes('--workspace-tabs') ? "sessionStorage.getItem('focus-audit-vault-origin')" : 'null'};
          return Promise.resolve(Response.json({email:'dialog-test@example.test',isSuperAdmin:false, ...(vaultwardenOrigin ? { vaultwardenOrigin } : {})}));
        } return browserFetch(input, options);
      };`,
    });
  }
  await call('Page.addScriptToEvaluateOnNewDocument', {
    source: `sessionStorage.setItem('fcj-demo-session-v1','{"email":"dialog-test@example.test"}');localStorage.setItem('fcj-ui-theme', ${JSON.stringify(theme)});`,
  });
  await call('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  if (sendHistoryAudit || mutationAudit) await call('Emulation.setFocusEmulationEnabled', { enabled: true });
  await call('Page.navigate', { url: new URL(accountMenuAudit ? '/app' : chatLoadingAudit ? '/app/chat' : '/app/mail', origin).href });
  const check = async (expression) => {
    for (let n = 0; n < 75; n++) {
      const observed = await evaluate(expression).catch(() => false);
      if (observed) return observed;
      await wait(95);
    }
    throw Error(
      'Not observed: ' +
        expression +
        '; focus: ' +
        (await evaluate('document.activeElement.outerHTML.slice(0,220)')),
    );
  };
  async function key(key, code, windowsVirtualKeyCode, modifiers = 0, text) {
    await call('Input.dispatchKeyEvent', {
      type: text ? 'keyDown' : 'rawKeyDown',
      key,
      code,
      windowsVirtualKeyCode,
      modifiers,
      ...(text ? { text } : {}),
    });
    await call('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode,
      modifiers,
    });
  }
  const openPath = (path) => call('Page.navigate', { url: new URL(path, origin).href });
  if (process.argv.includes('--workspace-frame')) {
    const frame = '[data-workspace-panel]';
    const rail = '[data-slot="right-context-toolbar"]';
    const aside = '[data-slot="context-panel"]';
    const open = '[aria-label="展开上下文面板"]';
    const close = '[aria-label="收起上下文面板"]';
    const measure = () => evaluate(`(() => {
      const f=document.querySelector('${frame}'), r=document.querySelector('${rail}'), a=document.querySelector('${aside}'), m=document.querySelector('[data-workspace-main]'), d=document.querySelector('.workspace-split-handle');
      const rect = el => {const b=el.getBoundingClientRect(); return {left:b.left,right:b.right,top:b.top,bottom:b.bottom,width:b.width};};
      const cs=getComputedStyle(f); return {frame:rect(f),rail:rect(r),aside:rect(a),main:rect(m),divider:d&&rect(d),frameColor:cs.borderTopColor,border:parseFloat(cs.borderTopWidth),railColor:getComputedStyle(r).borderInlineStartColor,dividerColor:d&&getComputedStyle(d).backgroundColor,overlay:a.hasAttribute('data-overlay')};
    })()`);
    const near=(a,b,label)=>assert.ok(Math.abs(a-b)<1.1,label+': '+a+' / '+b);
    for(const width of [1920,1440,1073,1072,1024,390]){
      await call('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
      for(const path of ['/app/settings/account','/app/mail']){
        await openPath(path);
        await check(`location.pathname===${JSON.stringify(path)} && !!document.querySelector('.workspace-split') && !!document.querySelector(${JSON.stringify(rail)})`);
        if(await evaluate(`!!document.querySelector(${JSON.stringify(close)})`)) await evaluate(`document.querySelector(${JSON.stringify(close)}).click()`);
        await check(`document.querySelector(${JSON.stringify(aside)})?.getBoundingClientRect().width<1`);
        const before=await measure();
        assert.equal(before.border,0);
        const edge = width >= 768 ? 12 : 0;
        near(width-before.frame.right,edge,'outer right margin');
        near(900-before.frame.bottom,edge,'outer bottom margin');
        if (width >= 768) near(before.frame.top,edge,'outer top margin');
        near(before.rail.top,before.frame.top,'rail top');
        near(before.rail.bottom,before.frame.bottom,'rail bottom');
        near(before.rail.right,before.frame.right,'rail right');
        if(width>=1024 && before.divider && before.divider.width>0){
          near(before.divider.top,before.frame.top,'split divider top');
          near(before.divider.bottom,before.frame.bottom,'split divider bottom');
          assert.equal(before.dividerColor,before.railColor);
        }
        await evaluate(`document.querySelector(${JSON.stringify(open)}).click()`);
        await check(`document.querySelector(${JSON.stringify(aside)})?.getBoundingClientRect().width>=260`);
        await wait(400);
        const after=await measure();
        near(after.aside.top,before.frame.top,'panel top');
        near(after.aside.bottom,before.frame.bottom,'panel bottom');
        near(after.aside.right,after.rail.left,'panel extends left of the fixed rail');
        near(after.rail.right,before.rail.right,'rail stays fixed');
        // Dock only when the full panel leaves more than 40rem for the split.
        if (before.main.width - after.aside.width > 640) {
          assert.equal(after.overlay,false);
          near(before.main.width-after.main.width,after.aside.width,'panel makes room to its left');
          assert.ok(after.main.width>640,JSON.stringify(after));
          if(width>=1440){
            await evaluate("document.querySelector('[aria-label=调整上下文面板宽度]').focus()");
            await key('ArrowLeft','ArrowLeft',37);
            await wait(400);
            const resized=await measure();
            assert.ok(resized.aside.width>after.aside.width,JSON.stringify(resized));
            await key('ArrowRight','ArrowRight',39);
          }
        } else {
          assert.equal(after.overlay,true);
          near(before.main.width,after.main.width,'narrow overlay keeps main width');
          assert.ok(after.aside.left>=after.frame.left,JSON.stringify(after));
        }
        await evaluate(`document.querySelector(${JSON.stringify(close)}).click()`);
        await check(`document.querySelector(${JSON.stringify(aside)})?.getBoundingClientRect().width<1`);
        console.log(width+'px '+path+' unified frame/dividers and right panel passed');
      }
    }
    break audit;
  }
  if (process.argv.includes('--workspace-sidebar')) {
    const active = '[data-sidebar="menu-button"][aria-label="邮件中心"]';
    const next = '[data-sidebar="menu-button"][aria-label="运营总览"]';
    const sidebar = '[data-slot="sidebar"][data-collapsible="icon"]';
    await check(`!!document.querySelector(${JSON.stringify(sidebar)}) && document.querySelector(${JSON.stringify(active)})?.getAttribute('aria-current') === 'page'`);
    await check(`!!document.querySelector('[aria-label="邮箱导航"] [aria-current="page"] svg')`);
    const inspect = () => evaluate(`(() => {
      const b = document.querySelector(${JSON.stringify(active)}), icon = b.querySelector('svg');
      const mail = document.querySelector('[aria-label="邮箱导航"] [aria-current="page"]');
      const otherMail = document.querySelector('[aria-label="邮箱导航"] [data-workspace-row="收藏"]');
      const a = b.getBoundingClientRect(), i = icon.getBoundingClientRect(), s = getComputedStyle(b);
      const expectedColor = (variable) => {
        const probe = document.createElement('span');
        probe.style.color = 'var(' + variable + ')';
        document.body.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      };
      return { width: i.width, button: a.width, offset: Math.abs(i.left+i.width/2-a.left-a.width/2),
        current: s.backgroundColor, mail: getComputedStyle(mail).backgroundColor,
        currentFill: expectedColor('--surface-rail-current'), hoverFill: expectedColor('--surface-rail-hover'),
        mailCurrent: expectedColor('--surface-row-current'), mailHover: expectedColor('--surface-row-hover'),
        controlRadius: s.getPropertyValue('--radius-control').trim(), rowRadius: s.getPropertyValue('--radius-row').trim(),
        shadow: s.boxShadow, transition: s.transitionDuration, radius: s.borderTopLeftRadius,
        weight: s.fontWeight, stroke: parseFloat(getComputedStyle(icon).strokeWidth) * i.width / 24, mailStroke: parseFloat(getComputedStyle(mail.querySelector('svg')).strokeWidth) * mail.querySelector('svg').getBoundingClientRect().width / 24, color: getComputedStyle(icon).color, otherColor: getComputedStyle(document.querySelector(${JSON.stringify(next)}).querySelector('svg')).color,
        railCurrentInk: expectedColor('--color-rail-icon-current'), railInk: expectedColor('--color-rail-icon'), labelColor: getComputedStyle(b.querySelector('span')).color, mailColor: getComputedStyle(mail).color, mailIcon: getComputedStyle(mail.querySelector('svg')).color, otherMailColor: getComputedStyle(otherMail).color, mailRadius: getComputedStyle(mail).borderTopLeftRadius };
    })()`);
    const metrics = await inspect();
    assert.ok(Math.abs(metrics.width - 18) < 0.1 && Math.abs(metrics.button - 36) < 0.1 && metrics.offset < 1, JSON.stringify(metrics));
    assert.equal(metrics.current, metrics.currentFill);
    assert.equal(metrics.mail, metrics.mailCurrent);
    assert.equal(metrics.radius, metrics.controlRadius);
    assert.equal(metrics.mailRadius, metrics.rowRadius);
    const alpha = fill => Number(fill.match(/\/ ([\d.]+)\)$/)?.[1]);
    assert.ok(alpha(metrics.hoverFill) > 0 && alpha(metrics.hoverFill) < alpha(metrics.currentFill) &&
      alpha(metrics.currentFill) < 1, 'the tint must let the shell gradient through and get stronger on selection');
    assert.equal(metrics.shadow, 'none');
    assert.equal(metrics.weight, '400');
    assert.ok(Math.abs(metrics.stroke - metrics.mailStroke) < 0.025, JSON.stringify(metrics));
    assert.equal(metrics.color, metrics.railCurrentInk);
    assert.notEqual(metrics.color, metrics.railInk);
    assert.equal(metrics.labelColor, metrics.mailColor);
    assert.equal(metrics.otherColor, metrics.railInk);
    if (theme === 'dark') assert.equal(metrics.otherColor, metrics.otherMailColor);
    assert.equal(metrics.transition, '0s');
    const hover = async selector => {
      const point = await evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x:r.left+r.width/2, y:r.top+r.height/2 }; })()`);
      await call('Input.dispatchMouseEvent', { type:'mouseMoved', ...point });
      return evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).backgroundColor`);
    };
    const mailFolder = '[aria-label="邮箱导航"] [data-workspace-row="收藏"]';
    const toggle = '[data-slot=sidebar-inner] [data-sidebar=trigger]';
    const search = '#search';
    const railControl = selector => evaluate(`(() => {
      const button = document.querySelector(${JSON.stringify(selector)});
      const icon = button.querySelector('svg');
      const b = button.getBoundingClientRect(), i = icon.getBoundingClientRect();
      const s = getComputedStyle(button), glyph = getComputedStyle(icon);
      return {
        x: b.x + b.width / 2, width: b.width, height: b.height, radius: s.borderRadius,
        iconX: i.x + i.width / 2, iconSize: i.width, stroke: glyph.strokeWidth,
        ink: glyph.color, opacity: s.opacity, iconOpacity: glyph.opacity,
        fill: s.backgroundColor, shadow: s.boxShadow,
      };
    })()`);
    const resting = await railControl(next);
    assert.equal(await evaluate("document.querySelector('[data-slot=sidebar-gap]').getBoundingClientRect().width"), 56);
    assert.equal(resting.x, 28, 'the Web controls stay centered in the collapsed rail');
    assert.equal(resting.fill, 'rgba(0, 0, 0, 0)');
    assert.deepEqual(await railControl(toggle), resting);
    assert.deepEqual(await railControl(search), resting);
    assert.equal(await hover(active), metrics.currentFill, 'hover must preserve the current route');
    assert.equal(await hover(toggle), metrics.hoverFill);
    const hovered = await railControl(toggle);
    const railHover = await hover(next);
    assert.equal(railHover, metrics.hoverFill);
    assert.deepEqual(await railControl(next), hovered);
    const highlightGap = await evaluate(`(() => {
      const [first, second] = document.querySelectorAll('.workspace-rail-route');
      const a = getComputedStyle(first), b = getComputedStyle(second);
      if (a.backgroundClip !== 'padding-box' || b.backgroundClip !== 'padding-box') return 0;
      return second.getBoundingClientRect().top - first.getBoundingClientRect().bottom
        + parseFloat(a.borderBottomWidth) + parseFloat(b.borderTopWidth);
    })()`);
    assert.equal(highlightGap, 6, 'adjacent hovered and selected highlights must remain separated');
    const tooltipMetrics = async (label, side) => {
      await check(`[...document.querySelectorAll('[data-slot=tooltip-content][data-open]')].some(el=>el.textContent.includes(${JSON.stringify(label)}))`);
      const m = await evaluate(`(() => {
        const popup = [...document.querySelectorAll('[data-slot=tooltip-content][data-open]')].find(el=>el.textContent.includes(${JSON.stringify(label)}));
        const arrow = popup.querySelector('[data-slot=tooltip-arrow]');
        const p = popup.getBoundingClientRect(), a = arrow.getBoundingClientRect(), cs = getComputedStyle(popup);
        const side = arrow.dataset.side;
        const edge = side === 'right' ? p.left : side === 'left' ? p.right : side === 'top' ? p.bottom : p.top;
        const center = side === 'left' || side === 'right' ? a.left+a.width/2 : a.top+a.height/2;
        return { side, fill:cs.backgroundColor, arrowFill:getComputedStyle(arrow).backgroundColor, ink: cs.color, border:cs.borderColor, width:a.width, edgeOffset:Math.abs(center-edge) };
      })()`);
      assert.equal(m.side, side, JSON.stringify(m));
      assert.equal(m.fill, 'rgb(255, 255, 255)');
      assert.equal(m.fill, m.arrowFill);
      assert.ok(m.width > 0 && m.edgeOffset < 2, JSON.stringify(m));
      return m;
    };
    const generic = await tooltipMetrics('运营总览', 'right');
    assert.equal(await evaluate("document.querySelector('#search').innerText.trim()"), '', 'Collapsed search must not paint inline text');
    assert.equal(await hover(search), railHover);
    assert.deepEqual(await railControl(search), hovered);
    const searchHint = await tooltipMetrics('全局搜索', 'right');
    assert.equal(searchHint.fill, generic.fill);
    await check("!![...document.querySelectorAll('[data-slot=tooltip-content][data-open]')].find(el => el.textContent.includes('全局搜索'))?.querySelector('kbd')");
    await evaluate("document.querySelector('#search').click()");
    await check("!![...document.querySelectorAll('[role=dialog]')].find(el=>el.textContent.includes('全局搜索'))");
    await key('Escape', 'Escape', 27);
    await check("![...document.querySelectorAll('[role=dialog][data-open]')].find(el=>el.textContent.includes('全局搜索'))");

    assert.equal(await hover(mailFolder), metrics.mailHover);
    const tool = '[aria-label="展开上下文面板"]';
    await hover(tool);
    const action = await tooltipMetrics('展开面板', 'left');
    assert.equal(generic.fill, action.fill);
    assert.equal(generic.ink, action.ink);
    assert.equal(generic.border, action.border);
    await evaluate("document.querySelector('[data-slot=sidebar-inner] [data-sidebar=trigger]').click()");
    await check("!!document.querySelector('[data-slot=sidebar][data-state=expanded]')");
    const expanded = await inspect();
    assert.equal(expanded.current, metrics.currentFill);
    assert.equal(expanded.mail, metrics.mailCurrent);
    assert.equal(expanded.color, expanded.railCurrentInk);
    assert.equal(expanded.mailIcon, metrics.mailIcon);
    assert.equal(expanded.labelColor, expanded.mailColor);
    assert.equal(expanded.otherColor, expanded.railInk);
    if (theme === 'dark') assert.equal(expanded.otherColor, expanded.otherMailColor);
    assert.equal(expanded.weight, '400');
    assert.ok(Math.abs(expanded.stroke - expanded.mailStroke) < 0.025 && Math.abs(expanded.width - 18) < 0.1, JSON.stringify(expanded));
    await evaluate("document.querySelector('[data-slot=sidebar-inner] [data-sidebar=trigger]').click()");
    await check(`!!document.querySelector(${JSON.stringify(sidebar)})`);
    await evaluate(`document.querySelector(${JSON.stringify(next)}).click()`);
    await check("location.pathname === '/app/home'");
    console.log('Shared rail geometry, hover and selection, mail rows, expand and navigation:', JSON.stringify(metrics));
    break audit;
  }
  if (readErrorWidthAudit) {
    const alert = '[data-slot=alert]';
    await check("Array.from(document.querySelectorAll('[data-slot=alert]')).some(el => el.textContent.includes('未能读取邮件') && el.textContent.includes('API contract violation'))");
    for (const width of [1920, 1440, 1024, 390]) {
      await call('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
      const dimensions = await evaluate(`(() => {
        const el = [...document.querySelectorAll('${alert}')].find(el => el.textContent.includes('未能读取邮件'));
        const rect = el.getBoundingClientRect(), pane = el.closest('.mx-message-list').getBoundingClientRect();
        return { width: rect.width, parent: pane.width, right: rect.right, viewport: innerWidth,
          xOffset: Math.abs(rect.left + rect.width / 2 - (pane.left + pane.width / 2)),
          yOffset: Math.abs(rect.top + rect.height / 2 - (pane.top + pane.height / 2)) };
      })()`);
      assert.ok(dimensions.width > 0 && dimensions.width <= dimensions.parent + 1 && dimensions.right <= dimensions.viewport + 1, JSON.stringify(dimensions));
      if (width >= 1024) assert.ok(dimensions.width < dimensions.parent * 0.75, JSON.stringify(dimensions));
      assert.ok(dimensions.xOffset < 2 && dimensions.yOffset < 2, 'Empty list error must be centered: ' + JSON.stringify(dimensions));
      console.log('Mail read alert ' + width + 'px: ' + JSON.stringify(dimensions));
    }
    inboxReadInvalid = false;
    await evaluate("[...document.querySelectorAll('[data-slot=alert]')].find(el=>el.textContent.includes('未能读取邮件')).querySelector('button').click()");
    await check("!Array.from(document.querySelectorAll('[data-slot=alert]')).some(el => el.textContent.includes('未能读取邮件'))");
    console.log('Retry replaces error with valid data');
    break audit;
  }
  if (process.argv.includes('--workspace-tabs')) {
    const panel = '[data-workspace-panel]';
    const content = '[data-workspace-content]';
    const fixtureKey = 'focus-audit-vault-origin';
    const pages = Object.values(workspacePaths);
    const vaultCount = "document.querySelectorAll('[data-sidebar=menu-button]:is([aria-label=保险库],[aria-label=保险箱])').length";
    const toolsActive = "!!document.querySelector('[data-sidebar=menu-button][aria-label=工具][aria-current=page]')";
    const assertVaultNav = async (enabled, width) => {
      if (width < 768) {
        await check("!!document.querySelector('header [data-sidebar=trigger]')");
        await evaluate("document.querySelector('header [data-sidebar=trigger]').click()");
        await check("!!document.querySelector('[data-sidebar=sidebar][data-mobile=true]')");
      }
      assert.equal(await evaluate(vaultCount), 0);
      assert.equal(await evaluate(toolsActive), enabled);
      if (width < 768) {
        await key('Escape', 'Escape', 27);
        await check("!document.querySelector('[data-sidebar=sidebar][data-mobile=true]')");
      }
    };
    for (const width of [1920, 1440, 1024, 768, 390, 375, 320]) {
      const height = width === 320 ? 568 : width === 375 ? 667 : 900;
      await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await evaluate(`sessionStorage.removeItem(${JSON.stringify(fixtureKey)})`);
      await openPath(toolPaths.vault);
      await check(`location.pathname === ${JSON.stringify(workspacePaths.home)} && !!document.querySelector(${JSON.stringify(content)})`);
      await assertVaultNav(false, width);
      for (const path of [...pages, toolPaths.vault]) {
        if (path === toolPaths.vault) {
          await evaluate(`sessionStorage.setItem(${JSON.stringify(fixtureKey)}, 'https://vault.example.test')`);
        }
        await openPath(path);
        await check(`location.pathname.startsWith(${JSON.stringify(path)}) && !!document.querySelector(${JSON.stringify(content)}) && !document.querySelector('[aria-label="正在加载页面"]')`);
        const layout = await evaluate(`(() => {
          const p = document.querySelector(${JSON.stringify(panel)});
          const c = document.querySelector(${JSON.stringify(content)});
          const a = p.getBoundingClientRect(), b = c.getBoundingClientRect();
          return { panes: p.querySelectorAll(':scope > [data-workspace-main] > [data-workspace-content]').length,
            outerTabs: p.querySelectorAll(':scope > [role=tablist], :scope > svg').length,
            top: b.top - a.top, width: b.width, right: b.right, viewport: innerWidth };
        })()`);
        assert.equal(layout.panes, 1, path);
        assert.equal(layout.outerTabs, 0, path);
        assert.equal(await evaluate("document.querySelectorAll('[data-slot=breadcrumb]').length"),0,path+' no page breadcrumb');
        assert.ok(Math.abs(layout.top) < 0.2 && layout.width > 0 && layout.right <= layout.viewport + 1, JSON.stringify(layout));
        if (path === workspacePaths.contacts || path === workspacePaths.tasks) {
          const main = '.workspace-split-main';
          await check(`!!document.querySelector('${main} h1')?.innerText.trim()`);
          await check(`document.querySelector('${main}').clientHeight === document.querySelector('.workspace-split').clientHeight`);
          if (width <= 390) {
            await evaluate(`document.querySelector('${main} [aria-label=展开侧栏]').click()`);
            await check("!!document.querySelector('.workspace-split-sidebar [aria-label=收起侧栏]')?.offsetWidth");
            const row = path === workspacePaths.contacts ? 'company' : 'routines';
            await evaluate(`document.querySelector('.workspace-split-sidebar [data-workspace-row="${row}"]').click()`);
            await check(`document.querySelector('${main} h1')?.innerText.trim() === '${row === 'company' ? '公司' : '例行任务'}'`);
            await check(`document.querySelector('${main}').clientHeight === document.querySelector('.workspace-split').clientHeight`);
          }
        }
        if (path === toolPaths.vault) await assertVaultNav(true, width);
        if (width >= 1024 && path === workspacePaths.mail) {
          const workflow = '[aria-label="邮件工作流"] [data-workspace-row="待回复"]';
          await check(`!!document.querySelector(${JSON.stringify(workflow)})`);
          await evaluate(`document.querySelector(${JSON.stringify(workflow)}).click()`);
          await check(`document.querySelector(${JSON.stringify(workflow)})?.getAttribute('aria-current') === 'page'`);
          await evaluate("document.querySelector('[aria-label=邮箱导航] [data-workspace-row=收件箱]').click()");
          await check(`document.querySelector(${JSON.stringify(workflow)})?.getAttribute('aria-current') !== 'page'`);
        }
        if (width >= 1024 && path === workspacePaths.tasks) {
          await check("!!document.querySelector('[aria-label=任务分类] [data-workspace-row=routines]')");
          await evaluate("document.querySelector('[aria-label=任务分类] [data-workspace-row=routines]').click()");
          await check("document.querySelector('[aria-label=任务分类] [data-workspace-row=routines]')?.getAttribute('aria-current') === 'page'");
        }
      }
      console.log('Workspace without top tabs: ' + width + 'px, ' + pages.length + ' core routes + authorized Vault; side navigation preserved.');
    }
    break audit;
  }
  if (process.argv.includes('--workspace-dialogs')) {
    const popup = '[data-slot=dialog-content][data-open],[data-slot=sheet-content][data-open]';
    const clickText = async (text, selector = 'button') => {
      const target = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(el => el.textContent.trim() === ${JSON.stringify(text)} && el.getClientRects().length)`;
      await check(`!!(${target})`);
      await evaluate(`(${target}).click()`);
    };
    const measure = async (title) => {
      const selector = JSON.stringify(popup);
      await check(`[...document.querySelectorAll(${selector})].some(el => el.querySelector('.workspace-dialog-title')?.textContent.trim() === ${JSON.stringify(title)})`);
      const dims = await evaluate(`(() => {
        const p = [...document.querySelectorAll(${selector})].find(el => el.querySelector('.workspace-dialog-title')?.textContent.trim() === ${JSON.stringify(title)});
        const h = p.querySelector('.workspace-dialog-header');
        const t = getComputedStyle(h.querySelector('.workspace-dialog-title'));
        const c = p.querySelectorAll('[data-dialog-corner-close]');
        const icon = c[0]?.querySelector('svg');
        return {
          header: getComputedStyle(h).backgroundImage.includes('gradient'),
          fullWidth: Math.abs(h.offsetWidth - p.clientWidth) <= 1,
          font: [t.fontSize,t.fontWeight,t.lineHeight],
          border: getComputedStyle(h).borderBottomWidth,
          close: c.length,
          sizes: c[0] && [c[0].offsetWidth,c[0].offsetHeight,parseFloat(getComputedStyle(icon).width),parseFloat(getComputedStyle(icon).height)],
          noAutofocus: !p.contains(document.activeElement),
        };
      })()`);
      assert.deepEqual(dims, {
        header: true, fullWidth: true, font: ['14px', '500', '20px'], border: '1px',
        close: 1, sizes: [24, 24, 14, 14], noAutofocus: true,
      }, title);
      await key('Escape', 'Escape', 27);
      await check(`!document.querySelector(${selector})`);
    };
    await evaluate(`localStorage.setItem('fcj-account-profile:dialog-test@example.test', '{"dataSource":"sample"}');`);
    await openPath(workspacePaths.home);
    await clickText('自定义首页');
    await measure('自定义首页');
    await openPath(workspacePaths.contacts);
    for (const title of ['新建联系人', '新建公司']) {
      await clickText('新建');
      await clickText(title, '[role=menuitem]');
      await measure(title);
    }
    await check("!!document.querySelector('button.workspace-data-grid-name')");
    await evaluate("document.querySelector('button.workspace-data-grid-name').click()");
    await clickText('编辑资料', '[role=menuitem]');
    await measure('编辑联系人');
    await openPath(workspacePaths.tasks);
    await clickText('新建待办');
    await measure('新建待办');
    await check("!!document.querySelector('[aria-label=任务分类] [data-workspace-row=routines]')");
    await evaluate("document.querySelector('[aria-label=任务分类] [data-workspace-row=routines]').click()");
    await clickText('新建例行任务');
    await measure('新建例行任务');
    await check("!!document.querySelector('button[aria-label=账户菜单]')");
    await evaluate("document.querySelector('button[aria-label=账户菜单]').click()");
    await check("!![...document.querySelectorAll('[aria-label=账户菜单] [role=menuitem]')].find(el=>el.textContent.includes('键盘快捷键'))");
    await evaluate("[...document.querySelectorAll('[aria-label=账户菜单] [role=menuitem]')].find(el=>el.textContent.includes('键盘快捷键')).click()");
    await measure('键盘快捷键');
    await openPath(workspacePaths.settings + '/connections?category=ai');
    await clickText('管理', '[role=article][aria-label="OpenAI Codex"] button');
    await measure('配置 OpenAI Codex');
    console.log('Shared dialog chrome: dashboard Sheet, CRM creation/editing, Tasks, Routines, shortcuts and Codex (' + theme + ').');
    break audit;
  }
  if (accountMenuAudit) {
    const trigger = "[...document.querySelectorAll('button[aria-label=账户菜单]')].find(el => el.getClientRects().length)";
    const menu = "document.querySelector('[aria-label=账户菜单][role=menu]')";
    const openMenu = async (width) => {
      if (width < 768 && !await evaluate("!!document.querySelector('[data-sidebar=sidebar][data-mobile=true]')")) {
        await check("!!document.querySelector('header [data-sidebar=trigger]')");
        await evaluate("document.querySelector('header [data-sidebar=trigger]').click()");
      }
      await check('!!(' + trigger + ')');
      await evaluate(trigger + ".click()");
      await check('!!(' + menu + ')');
    };
    for(const width of [1440,520]){
      await call('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
      await openMenu(width);
      const appearance=await evaluate(`(() => {
        const popup=${menu}, button=${trigger};
        const labels=[...popup.querySelectorAll('[role=menuitem]')].map(x=>x.textContent.trim());
        const {left,right}=popup.getBoundingClientRect();
        return { labels,account: popup.textContent.includes('dialog-test@example.test'), avatar: !!button.querySelector('[data-slot=avatar]'),
          withinViewport:left>=-1&&right<=innerWidth+1, demo:/Claude|Vercel|Enterprise|OpenAI|设计系统|消费限额|Active Projects|Design System/.test(popup.textContent), phantom:!![...document.querySelectorAll('body *')].find(el=>el.childElementCount===0 && ['Active Projects','消费限额','Design System','进行中的项目'].includes(el.textContent.trim())) };
      })()`);
      assert.ok(appearance.account && appearance.avatar && appearance.withinViewport && !appearance.demo && !appearance.phantom,JSON.stringify(appearance));
      assert.equal(appearance.labels.length,4,JSON.stringify(appearance));
      assert.ok(appearance.labels.some(x=>x.includes('偏好设置'))&&appearance.labels.some(x=>x.includes('主题'))&&appearance.labels.some(x=>x.includes('键盘快捷键'))&&appearance.labels.some(x=>x.includes('退出登录')));
      await evaluate(`[...${menu}.querySelectorAll('[role=menuitem]')].find(el=>el.textContent.includes('键盘快捷键')).click()`);
      await check("!!document.querySelector('[data-workspace-shortcuts][data-open]')");
      await key('Escape','Escape',27);
      await check("!document.querySelector('[data-workspace-shortcuts][data-open]')");
      await openMenu(width);
      await evaluate(`[...${menu}.querySelectorAll('[role=menuitem]')].find(el=>el.textContent.includes('偏好设置')).click()`);
      await check("location.pathname.startsWith('/app/settings')");
      await openPath('/app/home');
      console.log('Real account menu, no demo data, shortcuts and settings: '+width+'px');
    }
    break audit;
  }
  const click = async (selector) => {
    await check('!!document.querySelector(' + JSON.stringify(selector) + ')');
    await evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
  };
  const renderedMailBody = (text) =>
    `Array.from(document.querySelectorAll('.mx-thread-letter .mx-provider-message')).some(el => el.getClientRects().length > 0 && (el.shadowRoot?.querySelector('p')?.textContent ?? (el.matches('[data-plain]') ? el.textContent : '')).includes(${JSON.stringify(text)}))`;

  if (readStateAudit) {
    const row = 'button[data-mail-row-key]';
    const unreadAction = 'button[data-mail-action="unread"]';
    await check(`!!document.querySelector('${row}.unread')`);
    await click(row);
    for (let i=0; i<60 && !releaseDetail; i++) await wait(100);
    assert.equal(typeof releaseDetail,'function','Fixture received thread request');
    assert.deepEqual(readAuditState.unreadRequests, [], 'Opening must not mark a thread whose view has not loaded');
    releaseDetail();
    await check(renderedMailBody('本地旧邮件正文'));
    await check(`document.querySelector('${unreadAction}')?.getAttribute('aria-label')?.includes('未读')`);
    for (let i=0; i<40 && readAuditState.unreadRequests.length === 0; i++) await wait(100);
    assert.deepEqual(readAuditState.unreadRequests, [false], 'Viewing a loaded thread marks it read exactly once');
    await check(`!document.querySelector('${unreadAction}').disabled`);
    await click(unreadAction);
    await check(`document.querySelector('${unreadAction}')?.getAttribute('aria-label')?.includes('已读')`);
    await wait(100);
    assert.deepEqual(readAuditState.unreadRequests, [false,true], 'Manual mark-unread persists until the reader is reopened');
    await key('Escape', 'Escape', 27);
    await check(`!!document.querySelector('${row}.unread')`);
    readAuditState.reject();
    await click(row);
    await check("Array.from(document.querySelectorAll('[data-sonner-toast]')).some(el => el.textContent.includes('未能标记为已读'))");
    await key('Escape', 'Escape', 27);
    await check(`!!document.querySelector('${row}.unread')`);
    assert.deepEqual(readAuditState.unreadRequests, [false,true,false], 'Rejected auto-read rolls back and does not loop');
    readAuditState.accept();
    readAuditState.defer();
    releaseDetail = undefined;
    await openPath('/app/mail?thread=709e1111-0000-4000-8000-000000000001');
    for (let i=0; i<75 && !releaseDetail; i++) await wait(100);
    assert.equal(typeof releaseDetail,'function','Direct link loaded the selected conversation');
    assert.deepEqual(readAuditState.unreadRequests, [false,true,false]);
    releaseDetail();
    await check(`document.querySelector('${unreadAction}')?.getAttribute('aria-label')?.includes('未读')`);
    for (let i=0; i<40 && readAuditState.unreadRequests.length < 4; i++) await wait(100);
    assert.deepEqual(readAuditState.unreadRequests, [false,true,false,false], 'Direct link uses the same one-time read transition');
    await key('Escape', 'Escape', 27);
    await check(`!!document.querySelector('${row}:not(.unread)')`);
    assert.equal(await evaluate(`!!document.querySelector('${row} .mx-dot')`), false);
    console.log('Unread: list and direct link mark read once; manual unread persists; failure rolls back; read row loses unread styling and dot.');
    break audit;
  }
  if (chatLoadingAudit) {
    const list = '.cx-list-scroll';
    const listBusy = "document.querySelector('.cx-list-scroll')?.getAttribute('aria-busy')";
    const detailBusy = "document.querySelector('.cx-detail')?.getAttribute('aria-busy')";
    await check(`${listBusy} === 'true' && ${detailBusy} === 'true' && window.chatFixture.pending.inbox.length === 1`);
    await check("document.querySelectorAll('.cx-list-scroll [data-slot=skeleton]').length > 1");
    assert.equal(await evaluate("!!document.querySelector('.cx-detail-empty, .cx-empty')"), false);
    await evaluate("window.chatFixture.release('inbox')");
    await check(`${listBusy} === 'false' && !!document.querySelector('.cx-row')`);
    await click('.cx-row');
    await check(`${detailBusy} === 'true' && window.chatFixture.pending.messages.length === 1`);
    await check("document.querySelector('.cx-detail-head')?.textContent.includes('测试访客') && document.querySelectorAll('.cx-thread [data-slot=skeleton]').length > 1");
    await evaluate("window.chatFixture.release('messages')");
    await check(`${detailBusy} === 'false' && document.querySelector('.cx-thread').textContent.includes('测试历史消息')`);
    await click('[data-chat-back]');
    await check("!!document.querySelector('.cx-row')");
    await click('[aria-label="刷新会话"]');
    await check("window.chatFixture.pending.inbox.length === 1");
    await check(`${listBusy} === 'false' && document.querySelector('.cx-row').textContent.includes('测试访客')`);
    await evaluate("window.chatFixture.release('inbox', 'failed')");
    await check("document.querySelector('.cx-list-scroll').textContent.includes('加载下一页失败') && document.querySelector('.cx-row').textContent.includes('测试访客')");
    await call('Emulation.setDeviceMetricsOverride', { width: 720, height: 900, deviceScaleFactor: 1, mobile: false });
    await openPath('/app/chat');
    await check(`${listBusy} === 'true' && window.chatFixture.pending.inbox.length === 1`);
    assert.equal(await evaluate(`document.querySelector('${list}').scrollWidth <= document.querySelector('${list}').clientWidth`), true);
    await evaluate("window.chatFixture.release('inbox', 'empty')");
    await check(`${listBusy} === 'false' && !document.querySelector('.cx-row') && document.querySelector('${list}').textContent.includes('暂无会话')`);
    assert.equal(await evaluate("!!document.querySelector('.cx-list-scroll [data-slot=skeleton]')"), false);
    await openPath('/app/chat');
    await check(`${listBusy} === 'true' && window.chatFixture.pending.inbox.length === 1`);
    await evaluate("window.chatFixture.release('inbox', 'failed')");
    await check(`${listBusy} === 'false' && !!document.querySelector('.cx-list-scroll [role=alert]')`);
    console.log('Chat loading: conversation and history placeholders, retained rows on failed refresh, and narrow empty state.');
    break audit;
  }

  const focus = () =>
    evaluate(`(() => {
   const e=document.activeElement;
   return {tag:e.tagName, id:e.id, role:e.getAttribute('role'), slot:e.dataset.slot,
      label:e.getAttribute('aria-label'), tabs:e.tabIndex, inside:e.closest('[data-open][role]')?.dataset.slot};
 })()`);
  const trace = async (label) => {
    await wait(300);
    console.log(label, await focus());
  };
  const pointer = async (selector, button = 'left', horizontal = 0.5, vertical = 0.5, hold = 0) => {
    // Reconciliation can replace a row between two separate CDP evaluations.
    const point = await check(
      `(() => {
        const element = document.querySelector(${JSON.stringify(selector)});
        if (!element?.getClientRects().length) return null;
        element.scrollIntoView({block:'nearest'});
        const box = element.getBoundingClientRect();
        return {x:box.x+box.width*${horizontal},y:box.y+box.height*${vertical}};
      })()`,
    );
    await call('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      ...point,
      button,
      clickCount: 1,
    });
    if (hold) await wait(hold);
    await call('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      ...point,
      button,
      clickCount: 1,
    });
  };

  const routeCheck = (path) =>
    check(
      'location.pathname===' +
        JSON.stringify(path) +
        ' && !!document.querySelector("[data-workspace-content]")',
    );
  const field = (selector) =>
    check('document.activeElement.matches(' + JSON.stringify(selector) + ')');
  const bodyFocus = () => field('body');
  const dialog = '[data-slot=dialog-content][data-open]';
  const reply = '.mx-mail-compose-dialog[data-open]';
  const record = [];
  const ok = async (label) => {
    const item = [label, await focus()];
    record.push(item);
    console.log(JSON.stringify(item));
  };
  async function checkLateFailures(mailNotice, jobs) {
    const offers = [...jobs, crypto.randomUUID()].map((job, index) => ({
      receipt: crypto.randomUUID(), id: job.replaceAll('-', ''), kind: 'mail_new', mailNotice,
      title: index === jobs.length ? '另一个任务失败' : '重复的失败提醒', description: '模拟任务',
      path: mailNotice === 'send_failed' ? '/app/mail?tab=sent' : '/app/mail',
      recipient: 'dialog-test@example.test', sourceAccountId: 'system', workspaceScope: 'fixture',
      createdAt: new Date().toISOString(), previewRedacted: false, target: { type: 'mail_thread', threadId: '' },
    }));
    notificationOffers.push(...offers);
    await check("document.body.innerText.includes('另一个任务失败')");
    assert.deepEqual(notificationClaims.map(({ receipt, accept }) => accept && receipt).sort(),
      offers.map(({ receipt }) => receipt).sort(), 'A locally reported job still needs a positive delivery claim');
    assert.equal(await evaluate("document.body.innerText.includes('重复的失败提醒')"), false);
  }
  if (sendHistoryAudit) {
    const historyButton = "document.querySelector('[data-mail-folder-send-failure][title=查看发送记录]')";
    await check(`!!${historyButton}`);
    await check(`!!document.querySelector('[data-event="mailSendFailed"][data-placement="corner"]')`);
    await click('.mx-account-trigger');
    const other = "[...document.querySelectorAll('[role=menuitemradio]')].find(el => el.textContent.includes('second@example.test'))";
    await check(`!!${other}`);
    await evaluate(`${other}.click()`);
    await check("document.querySelector('.mx-account-trigger').textContent.includes('second@example.test')");
    await evaluate("history.pushState(null, '', '/app/home'); window.dispatchEvent(new Event('workspace:navigate'))");
    await check("location.pathname === '/app/home' && !document.querySelector('.mx-nav')");
    const fromCard = "[...document.querySelectorAll('[data-event=mailSendFailed] button')].find(el => el.textContent.trim() === '查看发送记录')";
    await check(`!!${fromCard}`);
    await evaluate(`${fromCard}.click()`);
    const historyDialog = "document.querySelector('[role=dialog]')";
    await check(`location.search === '?tab=sent' && ${historyDialog}?.textContent.includes('fixture@example.test') && ${historyDialog}?.textContent.includes('00000005')`);
    assert.equal(await evaluate(`${historyDialog}.textContent.includes('00000002')`), false);
    await key('Escape', 'Escape', 27);
    await check(`!${historyDialog} && !!${historyButton}`);
    await checkLateFailures('send_failed', ['709e7777-0000-4000-8000-000000000005']);
    await evaluate(`${historyButton}.click()`);
    await check(`${historyDialog}?.textContent.includes('等待发送') && ${historyDialog}?.textContent.includes('已发送箱已核对') && ${historyDialog}?.textContent.includes('已发送箱尚未核对')`);
    assert.equal(await evaluate(`${historyDialog}.textContent.includes('00000002')`), true);
    assert.equal(await evaluate("Object.keys(localStorage).some(k => k.includes('send-history'))"), false);
    assert.ok(historyEvents.some(([method, box]) => method === 'GET' && box === 'a'.repeat(64)));
    await evaluate("[...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent.trim() === '撤销发送').click()");
    await check(`${historyDialog}?.textContent.includes('已撤销') && !${historyDialog}?.textContent.includes('等待发送')`);
    historyBounce = true;
    await check(`${historyDialog}?.textContent.includes('至少一位收件人退信（SMTP 550）')`);
    await check(`${historyButton}?.textContent.includes('2')`);
    assert.equal(historyEvents.filter(([method]) => method === 'POST').length, 1);
    assert.equal(await evaluate("document.querySelectorAll('[data-sonner-toast]').length > 0"), true);
    console.log('Mail history: fresh-profile recovery with no local send data, scoped mailbox, separate Sent/acceptance/bounce, server undo, and no resend or persistent history.');
    break audit;
  }
  if (sendAudit) {
    const button = (label) => `[...document.querySelectorAll('button')].find(el => el.textContent.trim() === ${JSON.stringify(label)})`;
    async function press(label) {
      await check(`!!${button(label)} && !${button(label)}.disabled`);
      await evaluate(`${button(label)}.click()`);
    }
    async function fill(selector, text) {
      await pointer(selector);
      await call('Input.insertText', { text });
    }
    async function start(subject, body) {
      await press('写邮件');
      await fill(reply + ' [aria-label=收件人]', 'recipient@example.test');
      await key('Enter', 'Enter', 13);
      await fill(reply + ' .mx-compose-subject input', subject);
      await fill(reply + ' [contenteditable=true]', body);
    }
    await start('message A', 'draft A');
    await press('发送');
    await check(`!document.querySelector('${reply}') && !!${button('撤销发送')}`);
    await start('message B', 'draft B');
    await evaluate(`(() => {
      const picker = document.querySelector('${reply} input[type=file]');
      const transfer = new DataTransfer();
      transfer.items.add(new File(['proof payload'], 'proof.txt', { type: 'text/plain' }));
      picker.files = transfer.files;
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await check(`document.querySelector('${reply}').textContent.includes('proof.txt')`);
    const senderSelector = reply + ' button[aria-label^="发件人："]';
    await check(`(() => {
      const dialog = document.querySelector('${reply}');
      const sender = document.querySelector('${senderSelector}');
      if (!sender || sender.disabled || /正在上传|上传失败/.test(dialog.textContent)) return false;
      const r = sender.getBoundingClientRect();
      return !dialog.getAnimations().length && sender.contains(document.elementFromPoint(r.x+r.width/2, r.y+r.height/2));
    })()`);
    await pointer(senderSelector);
    await check("[...document.querySelectorAll('[role=menuitemradio]')].some(el => el.textContent.includes('second@example.test'))");
    assert.equal(await evaluate("[...document.querySelectorAll('[role=menuitemradio]')].some(el => el.textContent.includes('readonly@example.test'))"), false);
    await evaluate("[...document.querySelectorAll('[role=menuitemradio]')].find(el => el.textContent.includes('second@example.test')).click()");
    await check(`document.querySelector('${senderSelector}').getAttribute('aria-label').includes('second@example.test') && !/正在上传|上传失败/.test(document.querySelector('${reply}').textContent)`);
    assert.equal(await evaluate("document.querySelector('[aria-label^=邮箱账号]').getAttribute('aria-label').includes('fixture@example.test')"), true);
    await press('撤销发送');
    await check(`document.querySelector('${reply} [contenteditable=true]')?.textContent.includes('draft B')`);
    await press('发送');
    await check(`document.querySelector('${reply} [contenteditable=true]')?.textContent.includes('draft A')`);
    await key('Escape', 'Escape', 27);
    await evaluate("history.pushState(null, '', '/app/home'); window.dispatchEvent(new Event('workspace:navigate'))");
    await check("location.pathname === '/app/home' && !document.querySelector('.mx-nav')");
    for(let n=0;n<95 && !releaseSend;n++) await wait(100);
    assert.ok(releaseSend, 'Pending message should dispatch after route change');
    assert.equal(sendSubmissions.length, 2, 'Each intent is durably submitted once, before any undo');
    assert.equal(await evaluate(`!!${button('撤销发送')}`), false);
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].account, 'e'.repeat(64));
    assert.equal(sentPayloads[0].subject, 'message B');
    assert.match(sentPayloads[0].body, /draft B/);
    assert.match(sentPayloads[0].body, /Signature B/);
    assert.doesNotMatch(sentPayloads[0].body, /Signature A/);
    assert.deepEqual(sendUploads.map(file => file.account), ['a'.repeat(64), 'e'.repeat(64)]);
    for (const file of sendUploads) {
      assert.equal(file.filename, 'proof.txt');
      assert.deepEqual(file.bytes, Buffer.from('proof payload'));
    }
    assert.deepEqual(sentPayloads[0].stagedAttachments, [sendUploads[1].ref]);
    assert.deepEqual(sentPayloads[0].files, []);
    await evaluate("history.pushState(null, '', '/app/settings/security'); window.dispatchEvent(new Event('workspace:navigate'))");
    await press('退出登录');
    await check("location.pathname === '/app/settings/security' && document.body.innerText.includes('请完成后再退出')");
    assert.equal(await evaluate("!window.dispatchEvent(new Event('beforeunload', { cancelable: true }))"), true);
    releaseSend();
    await check("document.body.innerText.includes('邮箱服务已受理')");
    await press('退出登录');
    await check("location.pathname === '/sign-in' && !!document.querySelector('input[type=password]')");
    console.log('Mail sending: verified independent undo, sender signature and attachment, in-app navigation, and sign-out guard; mock send only.');
    break audit;
  }
  if (blockSenderAudit) {
    const choose = (label) => evaluate(`[...document.querySelectorAll('button, [role=menuitem]')].find(el => el.textContent.trim() === ${JSON.stringify(label)})?.click()`);
    const action = (label) => `[...document.querySelectorAll('[role=menuitem]')].some(el => el.textContent.trim() === ${JSON.stringify(label)})`;
    const escape = () => key('Escape', 'Escape', 27);
    const correctSender = "document.querySelector('[role=dialog]')?.textContent.includes('friend@example.test')";
    await check("!!document.querySelector('.mx-row')");
    assert.equal(detailReads, 0, 'Inbox loading must not fetch all thread projections');
    assert.deepEqual(mailWrites, []);
    await pointer('.mx-row', 'right');
    await check(action('屏蔽发件人'));
    assert.equal(await evaluate(action('取消屏蔽')), false, 'Must not choose the already blocked To-only participant');
    await choose('屏蔽发件人');
    await check(correctSender);
    await click('[role=dialog] [role=checkbox]');
    await check("document.querySelector('[role=dialog] [role=checkbox]').getAttribute('aria-checked') === 'true'");
    await escape();
    await check("!document.querySelector('[role=dialog]')");
    await evaluate("document.querySelector('.mx-row').focus()");
    await key('F10', 'F10', 121, 8);
    await check(action('屏蔽发件人'));
    await choose('屏蔽发件人');
    await check(correctSender);
    await check("document.querySelector('[role=dialog] [role=checkbox]').getAttribute('aria-checked') === 'false'");
    await choose('确认屏蔽');
    for (let n = 0; n < 30 && fixturePreferences.mailBlockedSenders.length < 2; n++) await wait(50);
    assert.deepEqual(mailWrites, ['/api/account/mail-preferences']);
    assert.deepEqual(fixturePreferences.mailBlockedSenders.map(({ email }) => email),
      ['friend@example.test', 'to-only@example.test']);
    await click('.mx-row');
    await pointer('button.mx-thread-more-btn');
    await check(action('取消屏蔽'));
    await escape();
    await check("!document.querySelector('[role=menu][data-open]')");
    senderUnavailable = true;
    await pointer('button.mx-thread-more-btn');
    await wait(550);
    assert.equal(await evaluate(action('取消屏蔽')), false);
    assert.equal(await evaluate(action('屏蔽发件人')), false);
    assert.deepEqual(mailWrites, ['/api/account/mail-preferences']);
    console.log('Block sender: row right-click, keyboard context and thread menu agree on verified From; no automatic move and cancelled opt-in resets.');
    break audit;
  }
  if (mutationAudit) {
    const row = id => `[data-mail-row-key="${id}"]`;
    const present = id => `!!document.querySelector(${JSON.stringify(row(id))})`;
    const nav = label => click(`[aria-label="邮箱导航"] [data-workspace-row="${label}"]`);
    const action = async (id, label) => {
      await pointer(row(id),'right');
      await check(`[...document.querySelectorAll('[role=menuitem]')].some(el=>el.textContent.includes(${JSON.stringify(label)}))`);
      await evaluate(`[...document.querySelectorAll('[role=menuitem]')].find(el=>el.textContent.includes(${JSON.stringify(label)})).click()`);
    };
    const account = async email => {
      await click('.mx-account-trigger');
      await check(`[...document.querySelectorAll('[role=menuitemradio]')].some(el=>el.textContent.includes(${JSON.stringify(email)}))`);
      await evaluate(`[...document.querySelectorAll('[role=menuitemradio]')].find(el=>el.textContent.includes(${JSON.stringify(email)})).click()`);
      await check(`document.querySelector('.mx-account-trigger').textContent.includes(${JSON.stringify(email)})`);
    };
    const waitJob = async n => {
      for (let i=0;i<75 && mutationJobs.size<n;i++) await wait(75);
      assert.equal(mutationJobs.size,n);
      return [...mutationJobs.values()][n-1];
    };
    const complete = (job, succeeded=true) => {
      if (succeeded) {
        if (job.action==='trash') job.row.folder=job.payload.restore?'inbox':'trash';
        else if (job.action==='star') job.row.starred=job.payload.starred;
        else if (job.action==='unread') job.row.unread=job.payload.unread;
      }
      job.state=succeeded?'succeeded':'failed';
    };
    const toast = (label, placement = 'top') => `[...document.querySelectorAll('[data-sonner-toast] [data-placement="${placement}"]')].some(el=>el.textContent.includes(${JSON.stringify(label)}))`;
    await check(present(mutationThread));
    await check(present(mutationSecond));
    await action(mutationThread,'移至废纸篓');
    // The request has not even been acknowledged: destination and source
    // both project immediately, and a mailbox switch cannot leak the overlay.
    const trash = await waitJob(1);
    await check(`!${present(mutationThread)} && ${present(mutationSecond)}`);
    assert.equal(typeof releaseMutationPost,'function');
    await nav('废纸篓');
    await check(present(mutationThread));
    await nav('收件箱');
    await check(`!${present(mutationThread)} && ${present(mutationSecond)}`);
    await account('second@example.test');
    await check(present(mutationThread));
    await account('fixture@example.test');
    await check(`!${present(mutationThread)} && ${present(mutationSecond)}`);
    assert.equal(mutationPosts.length,1);
    releaseMutationPost();
    await wait(650);
    assert.equal(await evaluate(toast('已移至废纸篓')),false);
    complete(trash);
    await check(toast('已移至废纸篓'));
    await nav('废纸篓');
    await check(present(mutationThread));
    await action(mutationThread,'从废纸篓恢复');
    const failed = await waitJob(2);
    await check(`!${present(mutationThread)}`);
    await nav('收件箱');
    await check(present(mutationThread));
    complete(failed,false);
    await check(toast('移回收件箱未全部完成', 'corner'));
    await check(`!${present(mutationThread)}`);
    await nav('废纸篓');
    await check(present(mutationThread));
    await action(mutationThread,'从废纸篓恢复');
    const restore = await waitJob(3);
    await nav('收件箱');
    await check(present(mutationThread));
    complete(restore);
    await check(toast('已移回收件箱'));
    await action(mutationThread,'收藏');
    const star = await waitJob(4);
    await nav('收藏');
    await check(present(mutationThread));
    complete(star);
    await wait(1400);
    await nav('收件箱');
    await check(present(mutationThread));
    await action(mutationThread,'标记为已读');
    const read = await waitJob(5);
    await check(`${present(mutationThread)} && !document.querySelector(${JSON.stringify(row(mutationThread))}).classList.contains('unread')`);
    await nav('所有邮件');
    await check(`${present(mutationThread)} && !document.querySelector(${JSON.stringify(row(mutationThread))}).classList.contains('unread')`);
    complete(read);
    await wait(1300);
    await nav('收件箱');
    failMutationCounts = true;
    await action(mutationThread,'归档');
    await check(toast('已归档'));
    await nav('已归档');
    await check(present(mutationThread));
    await action(mutationThread,'恢复到收件箱');
    await check(`!${present(mutationThread)}`);
    await nav('收件箱');
    await check(`${present(mutationThread)} && ${present(mutationSecond)}`);
    // The archive restore is visible optimistically before its read-back.
    // Wait for its conflicting actions to be re-enabled before selecting both.
    for(let i=0;i<60;i++){
      await pointer(row(mutationThread),'right');
      const allowed=await evaluate("!!document.querySelector('[role=menuitem][data-glide-row=archive]')");
      await key('Escape','Escape',27);
      if(allowed) break;
      if(i===59) assert.fail('Archive restore did not settle');
      await wait(100);
    }
    assert.ok(failedCountReads > 0, 'Ancillary counts failed while archive and restore still settled');
    failMutationCounts = false;
    // Batch admission sends distinct thread writes without treating either
    // queued receipt as a success. A partial failure restores actual state.
    await evaluate(`document.querySelector(${JSON.stringify(row(mutationThread))}).focus()`);
    await key('a','KeyA',65,2);
    await check("!!document.querySelector('[aria-label=批量邮件操作]')");
    await evaluate("[...document.querySelectorAll('[aria-label=批量邮件操作] button')].find(el=>el.textContent.includes('操作')).click()");
    await check("[...document.querySelectorAll('[role=menuitem]')].some(el=>el.textContent.includes('移到废纸篓'))");
    await evaluate("[...document.querySelectorAll('[role=menuitem]')].find(el=>el.textContent.includes('移到废纸篓')).click()");
    const batchLast=await waitJob(7);
    const batchFirst=[...mutationJobs.values()][5];
    await check(`!${present(mutationThread)} && !${present(mutationSecond)}`);
    assert.equal(await evaluate(toast('已移至废纸篓 2 个会话')),false);
    complete(batchFirst);
    complete(batchLast,false);
    await check(toast('已移至废纸篓 1 个会话', 'corner'));
    await check(toast('另有 1 个未全部完成', 'corner'));
    const failedRow=batchLast.row.id;
    await check(`!!document.querySelector('[data-placement="corner"] a[href="/app/mail?thread=${failedRow}"][aria-label="查看未完成项"]')`);
    await check(present(failedRow));
    await evaluate("document.querySelectorAll('[data-source=mail][data-placement=corner] [aria-label=关闭通知]').forEach(button=>button.click())");
    const failedIds = [...mutationJobs].filter(([, job]) => job.state === 'failed').map(([id]) => id);
    assert.equal(failedIds.length, 2);
    await checkLateFailures('mutation_failed', failedIds);
    assert.equal(mutationPosts.filter(({action})=>action!=='archive').length,7);
    console.log('Mail mutation async: delayed admission, stale lists, folder and account switch, success and failed restore, star/read, internal archive/restore despite count errors and batch reconciliation verified.');
    break audit;
  }
  if (rowContextAudit) {
    const archive = '[role=menuitem][data-glide-row="archive"]';
    const row = '.mx-message-list .mx-row';
    await check(`!!document.querySelector('${row}')`);
    assert.equal(await evaluate("document.querySelectorAll('.mx-message-list .mx-row-actions').length"), 0);
    await pointer(row, 'right');
    await check(`document.querySelector('${archive}')?.textContent.trim() === '归档'`);
    assert.deepEqual(mailWrites, [], 'Opening the menu must not archive or open the message');
    assert.equal(detailReads, 0);
    await key('Escape', 'Escape', 27);
    await check("!document.querySelector('[role=menu][data-open]')");
    await evaluate(`document.querySelector('${row}').focus()`);
    await key('F10', 'F10', 121, 8);
    await check(`!!document.querySelector('${archive}')`);
    await key('Escape', 'Escape', 27);
    await check("!document.querySelector('[role=menu][data-open]')");
    await call('Emulation.setDeviceMetricsOverride', { width: 600, height: 900, deviceScaleFactor: 1, mobile: false });
    await pointer(row, 'right');
    await check(`!!document.querySelector('${archive}')`);
    await pointer(archive);
    await check("[...document.querySelectorAll('[data-sonner-toast] [data-placement=top]')].some(el=>el.textContent.includes('已归档'))");
    await check(`!document.querySelector('${row}')`);
    assert.deepEqual(mailWrites, [{ account: 'a'.repeat(64), thread: '709e1111-0000-4000-8000-000000000001' }]);
    console.log('Mail row context: no trailing actions, right-click and Shift+F10, narrow viewport, and exactly one archive request verified.');
    break audit;
  }
  if (mailListInsetsAudit) {
    await check("!!document.querySelector('.mx-message-list .mx-row')");
    const insets = `(() => {
      const list = document.querySelector('.mx-message-list');
      const row = list.querySelector('.mx-row-entry');
      const style = getComputedStyle(list), rowStyle = getComputedStyle(row);
      return [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft, rowStyle.marginLeft, rowStyle.marginRight];
    })()`;
    // Since the mail list itself uses edge-to-edge scroll, spacing belongs to
    // its rows (unchanged by the outer sheet/vertical divider adjustment).
    assert.deepEqual(await evaluate(insets), ['14px', '0px', '14px', '0px', '8px', '8px']);
    await call('Emulation.setDeviceMetricsOverride', { width: 600, height: 900, deviceScaleFactor: 1, mobile: false });
    await check(`${insets}.join(' ') === '8px 0px 8px 0px 8px 8px'`);
    console.log('Mail list block insets 14/8px; 8px symmetric row margins on wide and narrow screens.');
    break audit;
  }
  if (rawMimeAudit) {
    await evaluate(`(() => {
      const save = URL.createObjectURL;
      const captured = new Map();
      URL.createObjectURL = (blob) => { const url = save.call(URL, blob); captured.set(url, blob); return url; };
      const click = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        if (!captured.has(this.href)) return click.call(this);
        const name = this.download;
        captured.get(this.href).text().then(bytes => { window.downloaded = { name, bytes }; });
      };
    })()`);
    const button = (label) => evaluate(`[...document.querySelectorAll('button, [role=menuitem]')].find(el => el.textContent.trim() === ${JSON.stringify(label)})?.click()`);
    await check("!!document.querySelector('.mx-row')");
    await pointer('.mx-row', 'right');
    await check("[...document.querySelectorAll('[role=menuitem]')].some(el=>el.textContent.includes('查看最新一封邮件原文'))");
    await button('查看最新一封邮件原文');
    await check("document.querySelector('pre')?.textContent.includes('newest@example.test')");
    await button('下载 .eml');
    await check("window.downloaded?.name?.endsWith('.eml')");
    assert.equal(await evaluate('window.downloaded.bytes'), rawFixture('c'.repeat(64)));
    assert.deepEqual(rawCalls, ['c'.repeat(64)]);
    await key('Escape', 'Escape', 27);
    await check("!document.querySelector('pre')");
    await evaluate("[...document.querySelectorAll('.mx-message-list button')].find(el => el.textContent.includes('本地已保存线程'))?.click()");
    const olderHeader = '[data-workspace-row="' + 'b'.repeat(64) + '"]';
    const olderTrigger = olderHeader + ' .mx-thread-trigger';
    const olderMenuTrigger = olderHeader + ' button[aria-label^="更多操作："]';
    const openOlderSource = async () => {
      await pointer(olderMenuTrigger);
      await check("[...document.querySelectorAll('[role=menuitem]')].some(el => el.textContent.trim() === '查看此封邮件原文')");
      await button('查看此封邮件原文');
    };
    await check(`!!document.querySelector(${JSON.stringify(olderTrigger)})`);
    if (await evaluate(`document.querySelector(${JSON.stringify(olderTrigger)}).getAttribute('aria-expanded') !== 'true'`))
      await click(olderTrigger);
    await openOlderSource();
    await check("document.querySelector('pre')?.textContent.includes('older raw source')");
    assert.equal(rawCalls.at(-1), 'b'.repeat(64));
    await button('下载 MIME');
    await check("window.downloaded?.name?.endsWith('.mime')");
    assert.equal(await evaluate('window.downloaded.bytes'), rawFixture('b'.repeat(64)));
    await key('Escape', 'Escape', 27);
    rawFailure = true;
    await openOlderSource();
    await check("document.querySelector('[role=dialog] [role=alert]')?.textContent.includes('无法读取')");
    assert.equal(await evaluate("[...document.querySelectorAll('[role=dialog] button')].find(el=>el.textContent.trim()==='下载 .eml')?.disabled"), true);
    console.log('Raw MIME: latest row, selected older message, exact download, MIME-only format and unavailable error verified.');
    break audit;
  }
  if (localRefreshAudit) {
    const list = '.mx-message-list';
    await check(`document.querySelector('${list}')?.textContent.includes('本地已保存线程')`);
    await check("!!document.querySelector('[data-mail-sync-state=complete]')");
    revision = 1;
    await evaluate("document.dispatchEvent(new Event('visibilitychange'))");
    for (let n=0;n<70 && !releaseInbox;n++) await wait(100);
    assert.ok(releaseInbox, 'Sync completion should trigger a list refresh');
    assert.equal(await evaluate(`document.querySelector('${list}')?.textContent.includes('本地已保存线程') && !document.querySelector('${list} [data-slot=skeleton]')`), true);
    releaseInbox();
    await check(`document.querySelector('${list}')?.textContent.includes('后台更新后的线程')`);
    await evaluate(`[...document.querySelectorAll('${list} button')].find(el=>el.textContent.includes('后台更新后的线程'))?.click()`);
    await check("new URLSearchParams(location.search).get('thread')?.startsWith('709e1111-')");
    await check(renderedMailBody('本地旧邮件正文'));
    revision = 2;
    await evaluate("document.dispatchEvent(new Event('visibilitychange'))");
    for (let n=0;n<70 && !releaseDetail;n++) await wait(100);
    assert.ok(releaseDetail, 'A pending targeted delta should refresh the thread');
    assert.equal(await evaluate(renderedMailBody('本地旧邮件正文')), true);
    releaseDetail();
    await check(renderedMailBody('增量新增的邮件'));
    console.log('Mail archive: sync refresh retained list rows and detail content while the delta was pending.');
    break audit;
  }
  if (process.argv.includes('--assistant-layout-only')) {
    const resize = (width) => call('Emulation.setDeviceMetricsOverride', {
      width, height: 850, deviceScaleFactor: 1, mobile: false,
    });
    const contact = 'aside#workspace-contact';
    const launcher = 'button[aria-label="打开招财 AI"]';
    const toggleOpen = 'button[aria-label="收起招财 AI 弹窗"]';
    const close = '#workspace-assistant button[aria-label="收起招财 AI"]';
    const popup = '#workspace-assistant[role=dialog][data-open]';
    const toast = '[data-sonner-toast][data-front="true"]';
    const q = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')';
    const shown = (selector) => '!!' + q(selector) + '?.getClientRects().length';
    const noOverlap = (upper, lower) =>
      q(upper) + '?.getBoundingClientRect().bottom <= ' + q(lower) + '?.getBoundingClientRect().top + 1';
    const nearTop = q(popup) + '?.getBoundingClientRect().top < 20';
    const notice = async (message) => evaluate(`(async () => {
      const url=performance.getEntriesByType('resource').map(x=>x.name).find(path=>/\\/sonner\\.js(?:\\?|$)/.test(path));
      if (!url) throw new Error('Cannot resolve the loaded Sonner module');
      const { toast }=await import(url);
      toast(${JSON.stringify(message)}, { duration: Infinity });
    })()`);
    await resize(1440);
    await openPath('/app/mail');
    await routeCheck('/app/mail');
    await check(shown(contact) + ' && ' + shown(launcher) + ' && !' + q(popup));
    await check(q(launcher + ' img') + '?.naturalWidth > 0');
    assert.equal(await evaluate(q(launcher) + '?.textContent.includes("问问招财 AI")'), true);
    const launcherWidth = await evaluate(q(launcher) + '.getBoundingClientRect().width');
    assert.ok(launcherWidth >= 420, 'Desktop launcher should be a wide banner');
    const workspace = '[data-workspace-content]';
    await click('button[aria-label*="Maya Chen"][aria-label*="Quote for square cotton"]');
    await check(q(contact) + '?.innerText.includes("Maya Chen")');
    const before = await evaluate(q(workspace) + '?.getBoundingClientRect().width');
    await click(launcher);
    await check(nearTop);
    await click(toggleOpen);
    await check('!' + q(popup));
    await notice('第一条模拟通知');
    await check(shown(toast));
    await check(noOverlap(toast, launcher));
    await evaluate(q(launcher) + '.focus()');
    await click(launcher);
    await check(shown(popup));
    await check('Math.abs(' + q(popup) + '.getBoundingClientRect().width - ' + launcherWidth + ') < 1');
    await check(noOverlap(toast, popup));
    assert.equal(await evaluate(q(popup) + '.contains(document.activeElement)'), false);
    assert.equal(await evaluate(q(workspace) + '?.getBoundingClientRect().width'), before);
    assert.equal(await evaluate(shown(contact)), true);
    await key('Tab', 'Tab', 9);
    await check(q(popup) + '.contains(document.activeElement)');
    const input = popup + ' textarea';
    await evaluate(q(input) + '.focus()');
    await call('Input.insertText', { text: '备用草稿' });
    await notice('第二条模拟通知');
    await check('document.querySelectorAll("[data-sonner-toast]").length === 2');
    await check(noOverlap(toast, popup));
    await key('Escape', 'Escape', 27);
    await check('!' + q(popup));
    assert.notEqual(await evaluate('document.activeElement.getAttribute("aria-label")'), '打开招财 AI');
    await check(noOverlap(toast, launcher));
    await click(launcher);
    await check(q(input) + '?.value === "备用草稿"');
    await click(toggleOpen);
    await check('!' + q(popup));
    await click(launcher);
    await click(close);
    await check('!' + q(popup));

    await resize(390);
    await check('!' + shown(contact));
    await check(q(launcher) + '.getBoundingClientRect().width < innerWidth');
    const contactTrigger = 'button[aria-label="联系人信息"]';
    await check(shown(contactTrigger));
    await click(contactTrigger);
    await check('!!document.querySelector("[data-slot=sheet-content][data-open]")');
    await key('Escape', 'Escape', 27);
    await check('!document.querySelector("[data-slot=sheet-content][data-open]")');
    await click(launcher);
    await check(shown(popup));
    await check(noOverlap(toast, popup));
    await check(q(popup) + '.getBoundingClientRect().width < innerWidth');
    await check('Math.abs(' + q(popup) + '.getBoundingClientRect().width - ' + q(toggleOpen) + '.getBoundingClientRect().width) < 1');
    assert.ok(await evaluate(q(toast) + '.getBoundingClientRect().top >= 0'), 'Front notice stays in the viewport');
    await evaluate('[...document.querySelectorAll("[data-sonner-toast] [data-close-button]")].forEach(button => button.click())');
    await check('!document.querySelector("[data-sonner-toast]")');
    await check(nearTop);
    await key('Escape', 'Escape', 27);
    await check('!' + q(popup));
    console.log('Assistant: floating without layout shift, stable mail contact panel, narrow contact sheet, draft, no auto-focus, keyboard, and both notification offsets verified.');
    break audit;
  }
  if (process.argv.includes('--workspace-fonts-only')) {
    const path = '/app/settings/account';
    const control = 'button[aria-label^="字体："]';
    await openPath(path);
    await routeCheck(path);
    await check(`document.querySelector(${JSON.stringify(control)})?.textContent.includes('跟随设备')`);
    await check("!document.documentElement.dataset.workspaceFont || document.documentElement.dataset.workspaceFont === 'system'");
    assert.ok(await evaluate("!!document.querySelector('a.font-credit[href*=HarmonyOS-Sans-LICENSE]')"));
    assert.equal(await evaluate("performance.getEntriesByType('resource').some(({name}) => /HarmonyOS_Sans_SC_.*\\.ttf/i.test(name))"), false,
      'System font default must not download HarmonyOS faces');
    for (const [value, name] of [
      ['pingfang-sc', 'PingFang SC'],
      ['microsoft-yahei', 'Microsoft YaHei'],
      ['noto-sans-sc', 'Noto Sans SC'],
      ['noto-serif-sc', 'Noto Serif SC'],
      ['lxgw-wenkai', 'LXGW WenKai'],
    ]) {
      await click(control);
      await click(`[role=menuitemradio][data-glide-row="${value}"]`);
      await check(`document.documentElement.dataset.workspaceFont === ${JSON.stringify(value)}`);
      const family = await evaluate('getComputedStyle(document.documentElement).fontFamily');
      assert.ok(family.split(',')[0].includes(name));
      assert.ok(family.includes('system-ui'), 'Unavailable device fonts must fall back to device/system fonts');
    }
    assert.equal(await evaluate("Array.from(document.fonts).filter(({family}) => /Noto |LXGW WenKai/.test(family)).length"), 0);
    assert.equal(await evaluate("performance.getEntriesByType('resource').some(({name}) => /(?:Noto(?:Sans|Serif)SC|LXGWWenKai).*\\.woff2/i.test(name))"), false);
    await openPath(path);
    await check(`document.documentElement.dataset.workspaceFont === 'lxgw-wenkai' && document.querySelector(${JSON.stringify(control)})?.textContent.includes('LXGW WenKai')`);
    await click(control);
    await click('[role=menuitemradio][data-glide-row="system"]');
    await check("!document.documentElement.dataset.workspaceFont || document.documentElement.dataset.workspaceFont === 'system'");
    assert.equal(await evaluate("performance.getEntriesByType('resource').some(({name}) => /HarmonyOS_Sans_SC_.*\\.ttf/i.test(name))"), false,
      'Optional local device-font choices must not trigger HarmonyOS downloads');
    await click(control);
    await click('[role=menuitemradio][data-glide-row="harmony"]');
    await check("document.documentElement.dataset.workspaceFont === 'harmony'");
    await check("getComputedStyle(document.documentElement).fontFamily.includes('HarmonyOS Sans SC')");
    assert.ok(await evaluate("!!document.querySelector('a.font-credit[href*=HarmonyOS-Sans-LICENSE]')"));
    const family = await evaluate('getComputedStyle(document.documentElement).fontFamily');
    assert.ok(family.split(',')[0].includes('HarmonyOS Sans SC'));
    assert.ok(family.includes('system-ui'), 'Unavailable HarmonyOS must fall back to device/system fonts');
    const loaded = await evaluate(`(async () => {
      await Promise.all([400, 500, 700].map(weight => document.fonts.load(weight + ' 14px "HarmonyOS Sans SC"', '中文ABC')));
      return Array.from(document.fonts).filter(face => face.family.includes('HarmonyOS Sans SC')).length;
    })()`);
    assert.equal(loaded, 0, 'HarmonyOS must have no bundled CSS FontFace');
    assert.equal(await evaluate("performance.getEntriesByType('resource').filter(({name}) => /HarmonyOS.*\\.(?:ttf|otf|woff2?)/i.test(name)).length"), 0);
    await openPath(path);
    await check(`document.documentElement.dataset.workspaceFont === 'harmony' && document.querySelector(${JSON.stringify(control)})?.textContent.includes('HarmonyOS Sans SC')`);
    assert.ok((await evaluate('getComputedStyle(document.documentElement).fontFamily')).includes('system-ui'));
    assert.equal(await evaluate("performance.getEntriesByType('resource').filter(({name}) => /HarmonyOS.*\\.(?:ttf|otf|woff2?)/i.test(name)).length"), 0);
    console.log('Workspace fonts: default system, six device-only options, unchanged fallback, persistent choice, visible original license and zero HarmonyOS font downloads verified.');
    break audit;
  }
  if (process.argv.includes('--settings-layout-only')) {
    for (const width of [2048,1700,1330,1268,1024,390]) {
      for (const [route, heading] of [
        ['account','account-profile-heading'], ['security','security-verification'],
      ]) {
        await call('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:false});
        const path='/app/settings/'+route;
        await openPath(path);
        await routeCheck(path);
        await check(`!!document.getElementById('${heading}')?.getClientRects().length`);
        const metrics=await evaluate(`(() => {
          const group=document.getElementById('${heading}').closest('section');
          const pane=group.closest('.workspace-split-main');
          const rows=[...group.querySelectorAll('dl > div')];
          const row=rows.at(-1);
          const rowStyle=getComputedStyle(row);
          const inset=group.closest('.workspace-pane-inset');
          const padding=getComputedStyle(inset);
          const usable=inset.clientWidth-parseFloat(padding.paddingLeft)-parseFloat(padding.paddingRight);
          return {
            available:pane.clientWidth, usable, group:group.clientWidth, groupScroll:group.scrollWidth,
            paneScroll:pane.scrollWidth, columns:rowStyle.gridTemplateColumns.trim().split(/ +/).length,
            assistant:!!document.querySelector('#workspace-assistant[data-open]')?.getClientRects().length,
            rowOverflow:rows.some(item=>item.scrollWidth>item.clientWidth+1 && getComputedStyle(item).display==='grid'),
            titleAligned:Math.abs(group.getBoundingClientRect().left-pane.querySelector('h1').getBoundingClientRect().left)<1,
          };
        })()`);
        assert.ok(Math.abs(metrics.group - Math.min(1024, metrics.usable)) <= 2, JSON.stringify({width,route,...metrics}));
        assert.ok(!metrics.rowOverflow && metrics.groupScroll <= metrics.group+1 &&
          metrics.paneScroll <= metrics.available+1, JSON.stringify({width,route,...metrics}));
        assert.ok(metrics.titleAligned, JSON.stringify({width,route,...metrics}));
        if (width>=1268) assert.equal(metrics.columns,2,JSON.stringify({width,route,...metrics}));
        if (width===390) assert.equal(metrics.columns,1);
        assert.equal(metrics.assistant,false);
        console.log(JSON.stringify({width,route,...metrics}));
      }
    }
    break audit;
  }
  if (process.argv.includes('--chat-data-only')) {
    await check("location.pathname==='/app/mail'");
    await evaluate(`localStorage.setItem('fcj-account-profile:dialog-test@example.test', '{"dataSource":"sample"}');`);
    await evaluate(`localStorage.setItem('fcj-chat', JSON.stringify([{
      id:'LT-001', status:'open', channel:'web', replies:['浏览器旧版本留言'], unread:true,
    }]));`);
    await openPath('/app/chat');
    await click('[data-chat-row-key="LT-001"]');
    await check("document.querySelector('[aria-label=聊天记录]')?.textContent.includes('浏览器旧版本留言')");
    assert.equal(await evaluate("!!document.querySelector('[data-workspace-content]') && !document.querySelector('[data-workspace-panel] > [role=tablist]')"), true);
    await click('[aria-label=标记星标]');
    await check("JSON.parse(localStorage.getItem('fcj-chat')).find(x=>x.id==='LT-001')?.starred");
    await openPath('/app/chat');
    await click('[data-chat-row-key="LT-001"]');
    await check("!!document.querySelector('[aria-label=取消星标]')");
    await check("document.querySelector('[aria-label=聊天记录]')?.textContent.includes('浏览器旧版本留言')");
    await check("!!document.querySelector('.cx-composer input[type=file]')");
    await evaluate(`(async () => {
      const canvas=document.createElement('canvas'); canvas.width=2; canvas.height=2;
      const png=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
      const input=document.querySelector('.cx-composer input[type=file]');
      const transfer=new DataTransfer();
      transfer.items.add(new File([png], 'fixture.png', {type:'image/png'}));
      input.files=transfer.files;
      input.dispatchEvent(new Event('change', {bubbles:true}));
    })()`);
    await check("!document.querySelector('[aria-label=发送回复]')?.disabled");
    await click('[aria-label=发送回复]');
    await click('[aria-label="查看原图 fixture.png"]');
    await check("!!document.querySelector('[role=dialog][data-open] img[src^=\"data:image/png\"]')");
    await wait(320);
    await pointer('[aria-label="关闭大图"]', 'left', 0.5, 0.03, 160);
    await check("!document.querySelector('[role=dialog][data-open]')");
    await click('[aria-label="查看原图 fixture.png"]');
    await check("!!document.querySelector('[role=dialog][data-open] img[src^=\"data:image/png\"]')");
    await key('Escape', 'Escape', 27);
    await check("!document.querySelector('[role=dialog][data-open]')");
    await evaluate(`localStorage.setItem('fcj-account-profile:dialog-test@example.test', '{"dataSource":"live"}');`);
    await openPath('/app/chat');
    await check("!!document.querySelector('.cx-detail') && !document.querySelector('.cx-row')");
    assert.ok(await evaluate("!document.body.textContent.includes('浏览器旧版本留言')"));
    assert.equal(await evaluate("!!document.querySelector('[aria-label=聊天账号筛选]')"), false);
    assert.deepEqual(await evaluate("[...document.querySelectorAll('[aria-label=会话分类] [data-workspace-row]')].map(row=>row.dataset.workspaceRow)"), ['all','unread','archived']);
    console.log('Chat example legacy data, reload persistence, lightbox and live-mode isolation verified.');
    break audit;
  }
  if (process.argv.includes('--workspace-width-only')) {
    await routeCheck('/app/mail');
    await evaluate(`localStorage.setItem('fcj-account-profile:dialog-test@example.test', '{"dataSource":"sample"}');`);
    const sections = ['home','mail','chat','contacts','settings/account'];
    const resize = (width) => call('Emulation.setDeviceMetricsOverride',{
      width,height:960,deviceScaleFactor:1,mobile:false,
    });
    for (const width of [2048,1440,1268,1024,900,650,390,320]) {
      await resize(width);
      for (const route of sections) {
        const path='/app/'+route;
        await openPath(path);
        await routeCheck(path);
        await check(`(() => {
          const page = document.querySelector('[data-workspace-content] > .business-content');
          return !!page?.firstElementChild && !page.querySelector(':scope > [aria-label="正在加载页面"]');
        })()`);
        const metrics=await evaluate(`(() => {
          const page=document.querySelector('[data-workspace-content] > .business-content');
          const viewport=page.closest('[data-workspace-content]');
          const visiblePanes=[...page.querySelectorAll('.workspace-split-main,.workspace-split-sidebar')].filter(n=>n.getClientRects().length);
          const body=document.documentElement;
          return { page:page.clientWidth, content:page.scrollWidth, panel:viewport.clientWidth, viewport:body.clientWidth,
            document:body.scrollWidth, paneOverflow:visiblePanes.some(n=>n.scrollWidth>n.clientWidth+2) };
        })()`);
        assert.ok(metrics.page>0 && metrics.content<=metrics.page+2 && metrics.document<=metrics.viewport+2 &&
          !metrics.paneOverflow,JSON.stringify({width,route,...metrics}));
      }
      console.log(`Workspace: 6 routes fit at ${width}px`);
    }
    for (const width of [2048,1330,390,320]) {
      if (width === 320) {
        await call('Emulation.setDeviceMetricsOverride', { width, height: 568, deviceScaleFactor: 1, mobile: false });
      } else await resize(width);
      await openPath('/app/mail');
      await routeCheck('/app/mail');
      await click('.mx-row');
      await check("!!document.querySelector('.mx-thread-letter')");
      if (width <= 390) {
        await check("document.querySelector('.workspace-split-main').clientHeight === document.querySelector('.workspace-split').clientHeight");
      }
      const article=await evaluate(`(() => {
        const node=document.querySelector('.mx-thread-letter');
        return { width: Math.round(node.getBoundingClientRect().width),
          available:node.parentElement.clientWidth, scroll:node.scrollWidth, inner:node.clientWidth,
          readingLimit:parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--width-workspace-reading')) };
      })()`);
      assert.ok(Number.isFinite(article.readingLimit) && Math.abs(article.width - Math.min(article.readingLimit,article.available))<=2 &&
        article.scroll<=article.inner+2,JSON.stringify({width,...article}));
      await openPath('/app/chat');
      await routeCheck('/app/chat');
      if (width >= 1330) {
        await check("!!document.querySelector('.cx-nav input')");
        const gap = await evaluate(`document.querySelector('.cx-nav input').getBoundingClientRect().top -
          document.querySelector('.cx-nav .workspace-sidebar-header').getBoundingClientRect().bottom`);
        assert.equal(gap, 12, 'Chat has one shared header-to-search gap');
      }
      await click('.cx-row');
      await check("!!document.querySelector('.cx-detail-head')?.getClientRects().length && !!document.querySelector('.cx-thread')");
      if (width <= 390) {
        await check(`(() => {
          const pane = document.querySelector('.cx-detail');
          const header = pane.querySelector('.cx-detail-head');
          const editor = pane.querySelector('.cx-compose-editor')?.getBoundingClientRect();
          const actions = pane.querySelector('.cx-composer-actions')?.getBoundingClientRect();
          return pane.clientHeight === pane.closest('.workspace-split').clientHeight &&
            header.scrollWidth <= header.clientWidth && editor?.height > 0 && editor.bottom <= actions?.top + 1;
        })()`);
      }
      const chat=await evaluate(`(() => {
        const pane=document.querySelector('.cx-detail');
        const thread=document.querySelector('.cx-thread');
        const bubbles=[...thread.querySelectorAll('.cx-turn-body')];
        return { thread:thread.clientWidth, pane:pane.clientWidth, bubbles:bubbles.length,
          available:thread.parentElement.clientWidth,
          readingLimit:parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--width-workspace-reading')),
          overflow:bubbles.some(n=>n.scrollWidth>n.clientWidth+2), scroll:thread.scrollWidth };
      })()`);
      assert.ok(chat.bubbles>0 && !chat.overflow && chat.scroll<=chat.thread+2 &&
        Number.isFinite(chat.readingLimit) && Math.abs(chat.thread-Math.min(chat.available,chat.readingLimit))<=2,JSON.stringify({width,...chat}));
      console.log(`Mail reading column and chat detail verified at ${width}px`);
    }
    break audit;
  }
  const fullRoutes = [
    '/app/home',
    '/app/settings/account',
    '/app/contacts',
    '/app/chat',
    '/app/mail',
  ];
  for (const path of fullRoutes) {
    await openPath(path);
    await routeCheck(path);
    await bodyFocus();
    assert.equal(await evaluate("document.querySelectorAll('[data-workspace-content]').length"), 1, path);
    assert.equal(await evaluate("document.querySelector('[data-workspace-content]').getAttribute('tabindex')"), null, path);
    assert.equal(await evaluate("document.querySelectorAll('[data-workspace-panel] > [role=tablist]').length"), 0, path);
    await ok(path + ' arrival');
  }
  const listRow = '.mx-row';
  await check('!!document.querySelector(".mx-row")');
  await key('j', 'KeyJ', 74, 0, 'j');
  await field('.mx-row');
  await ok('J from an unfocused list focuses a real row');
  await pointer(listRow, 'right');
  await check("!!document.querySelector('[role=menu][data-open]')");
  await key('ArrowDown', 'ArrowDown', 40);
  await check("!!document.activeElement.closest('[role=menu][data-open]')");
  await key('Escape', 'Escape', 27);
  await check("!document.querySelector('[role=menu][data-open]')");
  await field(listRow);
  await ok('right-click menu: ArrowDown then Esc');
  await pointer(listRow);
  await check("!!document.querySelector('.mx-letter')");
  await pointer('.mx-letter h2');
  await bodyFocus();
  await key('r', 'KeyR', 82, 0, 'r');
  await check(
    "!!document.querySelector('.mx-mail-compose-dialog[data-open] [contenteditable=true]')",
  );
  await bodyFocus();
  await ok('reply after lazy editor mount');
  await key('Tab', 'Tab', 9);
  await check("!!document.activeElement.closest('.mx-mail-compose-dialog')");
  await key('Tab', 'Tab', 9, 8);
  await check("!!document.activeElement.closest('.mx-mail-compose-dialog')");
  await key('Escape', 'Escape', 27);
  await check("!document.querySelector('.mx-mail-compose-dialog[data-open]')");
  await bodyFocus();
  await key('r', 'KeyR', 82, 0, 'r');
  await check("!!document.querySelector('.mx-mail-compose-dialog[data-open]')");
  await pointer(reply + ' [aria-label=关闭]');
  await check("!document.querySelector('.mx-mail-compose-dialog[data-open]')");
  await bodyFocus();
  await key('r', 'KeyR', 82, 0, 'r');
  await check("!!document.querySelector('.mx-mail-compose-dialog[data-open]')");
  await bodyFocus();
  await ok('R → Esc → R and R → X → R');
  if (process.argv.includes('--close-edge-only')) {
    for (const [x, y] of [[0.5, 0.12], [0.5, 0.88], [0.12, 0.5], [0.88, 0.5]]) {
      await wait(180);
      await pointer(reply + ' [aria-label=关闭]', 'left', x, y, 160);
      await check(`!document.querySelector('${reply}')`);
      await bodyFocus();
      if (x !== 0.88) {
        await key('r', 'KeyR', 82, 0, 'r');
        await check(`!!document.querySelector('${reply}')`);
      }
    }
    console.log('Reply close: four physical edges dismiss without moving keyboard focus.');
    break audit;
  }
  await pointer(reply + ' [contenteditable=true]');
  await field('.mx-mail-compose-dialog [contenteditable=true]');
  await key('r', 'KeyR', 82, 0, 'r');
  await check("document.activeElement.textContent === 'r'");
  await call('Input.imeSetComposition', { text: '中文', selectionStart: 2, selectionEnd: 2 });
  await evaluate(
    "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true,isComposing:true}))",
  );
  await check("!!document.querySelector('.mx-mail-compose-dialog[data-open]')");
  await call('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
  await ok('reply typing R and composing Escape do not fire shortcuts');
  if (process.argv.includes('--link-controls-only')) {
    const linkInput = '[data-editor-selection-menu] [aria-label=链接地址]';
    const selectForLink = async () => {
      await pointer(reply + ' [contenteditable=true]');
      await evaluate(`(() => {
        const field = document.querySelector('${reply} [contenteditable=true]');
        const range = document.createRange();
        range.selectNodeContents(field);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
      })()`);
      await pointer('[data-editor-selection-menu] button[aria-label=添加链接]');
      await check(`!!document.querySelector(${JSON.stringify(linkInput)})`);
    };
    const linkAction = (label) =>
      evaluate(
        `[...document.querySelectorAll('[data-editor-selection-menu] [data-slot=item-actions] [data-slot=button]')].find(e=>e.textContent.trim()===${JSON.stringify(label)}).click()`,
      );
    await selectForLink();
    await evaluate(`document.querySelector('button[aria-label="搜索邮件"]')?.click()`);
    await check(`!!document.querySelector('.mx-search [data-slot=workspace-input]')`);
    assert.equal(
      await evaluate(`(() => {
      const url = document.querySelector(${JSON.stringify(linkInput)});
      const search = document.querySelector('.mx-search [data-slot=workspace-input]');
      if (!search || url.dataset.slot !== 'workspace-input' || url.type !== 'text' || search.type !== 'search') return false;
      const a = getComputedStyle(url), b = getComputedStyle(search);
      return ['height','borderRadius','paddingInlineStart','paddingInlineEnd','fontSize','borderColor'].every(k=>a[k]===b[k]);
    })()`),
      true,
    );
    await pointer(linkInput);
    await call('Input.insertText', { text: 'javascript:invalid' });
    await linkAction('应用');
    await check(
      `document.querySelector(${JSON.stringify(linkInput)})?.getAttribute('aria-invalid')==='true'`,
    );
    await linkAction('取消');
    await check(
      `!document.querySelector(${JSON.stringify(linkInput)}) && !document.querySelector('.mx-compose-content a')`,
    );
    await selectForLink();
    await pointer(linkInput);
    await call('Input.insertText', { text: 'reader@example.com' });
    await key('Enter', 'Enter', 13);
    await check(
      '!!document.querySelector(\'.mx-compose-content a[href="mailto:reader@example.com"]\')',
    );
    await ok('link panel shares search styling and cancel/apply behavior');
  }

  await pointer(reply + ' [aria-label=稍后发送]');
  await check(
    "!![...document.querySelectorAll('[role=menuitem]')].find(e=>e.textContent.includes('自选时间'))",
  );
  await pointer('[role=menuitem][data-glide-row=custom]');
  await check(
    "[...document.querySelectorAll('[data-mail-schedule-dialog][data-open] button')].some(e=>e.textContent.trim()==='确认定时')",
  );

  await check(
    "!!document.querySelector('[data-mail-schedule-dialog][data-open]') && !document.activeElement.closest('[data-mail-schedule-dialog]')",
  );
  await key('Escape', 'Escape', 27);
  await check(
    "!document.querySelector('[data-mail-schedule-dialog][data-open]') && !!document.querySelector('.mx-mail-compose-dialog[data-open]')",
  );
  await ok('nested schedule Esc closes top only');
  await key('Escape', 'Escape', 27);
  await check("!document.querySelector('.mx-mail-compose-dialog[data-open]')");
  await bodyFocus();
  await check("!document.querySelector('.mx-mail-compose-dialog')");
  await openPath('/app/mail');
  await routeCheck('/app/mail');
  await pointer('.mx-row');
  await click('[data-mail-action=forward]:not(:disabled)');
  await check("!!document.querySelector('.mx-mail-compose-dialog [contenteditable=true]')");
  assert.equal(
    await evaluate("!!document.activeElement.closest('.mx-mail-compose-dialog')"),
    false,
  );
  await key('Escape', 'Escape', 27);
  await check("!document.querySelector('.mx-mail-compose-dialog[data-open]')");
  await check("!document.querySelector('.mx-mail-compose-dialog')");
  await key('k', 'KeyK', 75, 2);
  await check("!!document.querySelector('[aria-label=搜索工作台]')");
  assert.equal(
    await evaluate("!!document.activeElement.closest('.global-search-dialog,[role=dialog]')"),
    false,
  );
  await key('Tab', 'Tab', 9);
  await check("!!document.activeElement.closest('[role=dialog]')");
  await key('Escape', 'Escape', 27);
  await check("!document.querySelector('[aria-label=搜索工作台]')");
  await ok('search open, explicit Tab, Esc');
  await openPath('/app/mail');
  await routeCheck('/app/mail');
  await pointer('.mx-write');
  await check("!!document.querySelector('.mx-mail-compose-dialog [contenteditable=true]')");
  assert.equal(
    await evaluate("!!document.activeElement.closest('.mx-mail-compose-dialog')"),
    false,
  );
  await key('Escape', 'Escape', 27);
  await check("!document.querySelector('.mx-mail-compose-dialog[data-open]')");
  await ok('compose open and close');
  await openPath('/app/contacts');
  await routeCheck('/app/contacts');
  await pointer('[aria-label=添加过滤]');
  await check("!!document.querySelector('[data-slot=popover-content][data-open]')");
  await field('[aria-label=添加过滤]');
  await key('Escape', 'Escape', 27);
  await ok('CRM filter does not autofocus on opening');
  await evaluate(
    "Array.from(document.querySelectorAll('button')).find(e=>e.textContent.trim()==='新建').click()",
  );
  await check(
    "Array.from(document.querySelectorAll('[role=menuitem]')).some(e=>e.textContent.includes('新建联系人'))",
  );
  await evaluate(
    "Array.from(document.querySelectorAll('[role=menuitem]')).find(e=>e.textContent.includes('新建联系人')).click()",
  );
  await check("!!document.querySelector('#customer-name')");
  await check("!document.activeElement.closest('[role=dialog]')");
  await ok('new contact does not focus first field');
  await pointer('#customer-source');
  await check("!!document.querySelector('[data-slot=select-content][data-open]')");
  await check("!!document.activeElement.closest('[data-slot=select-content][data-open]')");
  await ok('Base UI select open retains built-in option navigation');
  await key('Escape', 'Escape', 27);
  await check(
    "!document.querySelector('[data-slot=select-content][data-open]') && !!document.querySelector('#customer-name')",
  );
  await check("!document.activeElement.closest('[data-slot=select-content]')");
  assert.equal(await evaluate('document.activeElement.id'), 'customer-source');
  await ok('select Esc restores trigger');
  await key('Escape', 'Escape', 27);
  await check("!document.querySelector('#customer-name')");
  await openPath('/app/chat');
  await routeCheck('/app/chat');
  await check("!!document.querySelector('.cx-row, .cx-compose-editor [contenteditable=true]')");
  await evaluate("if (!document.querySelector('.cx-compose-editor [contenteditable=true]')) document.querySelector('.cx-row')?.click()");
  await check("!!document.querySelector('.cx-compose-editor [contenteditable=true]')");
  await bodyFocus();
  const notes = '[role=tab][data-value=note]';
  await check(
    "Array.from(document.querySelectorAll('[role=tab]')).some(e=>e.textContent.trim()==='私人便签')",
  );
  await evaluate(
    "Array.from(document.querySelectorAll('[role=tab]')).find(e=>e.textContent.trim()==='私人便签').click()",
  );
  await check("!!document.querySelector('[aria-label=输入私人便签][contenteditable=true]')");
  await bodyFocus();
  await pointer('[aria-label=输入私人便签][contenteditable=true]');
  await field('[aria-label=输入私人便签][contenteditable=true]');
  await call('Input.imeSetComposition', { text: '中文测', selectionStart: 3, selectionEnd: 3 });
  await evaluate(
    "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true,isComposing:true}))",
  );
  await field('[aria-label=输入私人便签][contenteditable=true]');
  await check("document.activeElement.textContent.includes('中文测')");
  assert.equal(
    await evaluate("document.querySelectorAll('.cx-thread-panel [contenteditable]').length"),
    0,
  );
  await call('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
  await ok('chat note switch and IME Enter does not submit');
  await call('Emulation.setDeviceMetricsOverride', {
    width: 440,
    height: 860,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await openPath('/app/settings');
  await routeCheck('/app/settings');
  await click('.workspace-nav-row[data-workspace-row=account]');
  await check(
    "location.pathname==='/app/settings/account' && document.activeElement===document.body",
  );
  await click('[data-workspace-back]');
  await check("location.pathname==='/app/settings' && document.activeElement===document.body");
  await pointer('[aria-label=打开导航]');
  await check(
    "document.activeElement === document.querySelector('[data-sidebar=sidebar][data-mobile=true][data-open]')",
    // Focus the modal container, never an input or navigation item automatically.
  );
  await key('Tab', 'Tab', 9);
  await check("!!document.activeElement.closest('[data-sidebar=sidebar][data-mobile=true]')");
  await key('Escape', 'Escape', 27);
  await check("!document.querySelector('[data-sidebar=sidebar][data-mobile=true][data-open]')");
  await check("!document.activeElement.closest('[data-sidebar=sidebar][data-mobile=true]')");
  assert.notEqual(await evaluate("document.activeElement.getAttribute('aria-label')"), '打开导航');
  await ok('mobile navigation Sheet');
  console.log(JSON.stringify(record, null, 2));
} finally {
  await browser?.close();
}
