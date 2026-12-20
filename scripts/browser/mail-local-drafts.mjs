import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const withProvider = process.argv.includes('--provider');
const withCheckpoint = process.argv.includes('--checkpoint');
const folder = await mkdtemp(join(tmpdir(), 'getrich-hmr-chrome-'));
const chrome = spawn(
  process.env.CHROME_BINARY ||
    (process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : 'chromium'),
  [
    '--headless',
    '--no-first-run',
    '--disable-background-networking',
    '--remote-debugging-port=0',
    '--user-data-dir=' + folder,
    'about:blank',
  ],
  { stdio: 'ignore' },
);
let ws;
try {
  let dev;
  for (let n = 0; n < 50; n++) {
    try {
      dev = (await readFile(join(folder, 'DevToolsActivePort'), 'utf8')).split('\n')[0];
      break;
    } catch {
      await wait(100);
    }
  }
  assert.ok(dev, 'Chromium did not start. Check CHROME_BINARY.');
  const [page] = await fetch('http://127.0.0.1:' + dev + '/json/list').then((r) => r.json());
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok, fail) => {
    ws.addEventListener('open', ok, { once: true });
    ws.addEventListener('error', fail, { once: true });
  });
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

  const origin = new URL(process.env.GETRICH_BROWSER_BASE_URL || 'http://127.0.0.1:4431');
  assert(['localhost', '127.0.0.1'].includes(origin.hostname), 'local build fixture required');
  await call('Page.enable');
  await call('Network.enable');
  await call('Network.setBlockedURLs', { urls: ['https://*/*'] });
  await call('Page.addScriptToEvaluateOnNewDocument', {
    source: `{
   const email = sessionStorage.getItem('mail-draft-fixture-owner') || 'draft-owner@example.test';
   sessionStorage.setItem('fcj-demo-session-v1',JSON.stringify({email}));
   localStorage.setItem('fcj-account-profile:'+email,JSON.stringify({dataSource:sessionStorage.getItem('mail-draft-fixture-mode') || 'live'}));
   const hasProvider = ${withProvider};
   const hasCheckpoint = ${withCheckpoint};
   const sendBase = '/api/integrations/nylas/mail/send';
   const fixtureJobId = '90000000-0000-4000-8000-000000000001';
   window.fixtureSendReads = [];
   const providerKey = 'fixture-provider-draft:' + email;
   const originalFetch = window.fetch;
   window.mailFixtureWrites = [];
   window.fetch = async (input, options) => {
     const req = input instanceof Request ? input : new Request(input,options);
     const path = new URL(req.url, location.origin).pathname;
     if (!path.startsWith('/api/')) return originalFetch(input, options);
     const drafts = '/api/integrations/nylas/mail/drafts';
     if (req.method !== 'GET') {
       window.mailFixtureWrites.push(path);
       if (hasCheckpoint && path.endsWith('/release')) {
         const { account } = await req.json();
         if (account !== 'a'.repeat(64)) return Response.json({error:'forbidden'},{status:403});
         return Response.json({released:true});
       }
       if (hasCheckpoint && path === drafts + '/save') return Response.json({error:'provider_unavailable'},{status:502});
       if (hasProvider && path === drafts + '/save') {
         const input = await req.json();
         const existing = JSON.parse(sessionStorage.getItem(providerKey) || 'null');
         if (input.content.subject === '断网草稿') return Response.json({ error: 'provider_unavailable' }, { status: 502 });
         if (input.id && (existing?.revision !== input.revision || existing?.id !== input.id)) {
           return Response.json({ error: 'mail_draft_conflict' }, { status: 409 });
         }
         if (existing && !input.id && input.localId === existing.localId) return Response.json(existing);
         const row = { id: 'provider-draft-id', revision: crypto.randomUUID().replaceAll('-', '').repeat(2),
           localId: input.localId, readOnly: false, hasAttachments: false, content: input.content, updatedAt: Math.floor(Date.now() / 1000) };
         sessionStorage.setItem(providerKey, JSON.stringify(row));
         return Response.json(row);
       }
       return Response.json({error:'fixture_write_forbidden'},{status:403});
     }
     if (hasCheckpoint && path === '/api/integrations/nylas/mail/send-history') {
       const known = sessionStorage.getItem('fixture-late-send-proof');
       const items = known ? [{ jobId: fixtureJobId, submittedAt: '2026-01-01T00:00:00Z',
         updatedAt: '2026-01-01T00:01:00Z', state: known,
         ...(known === 'sent' ? { sentCopyConfirmedAt: '2026-01-01T00:01:00Z' } : {}) }] : [];
       return Response.json({items,truncated:false});
     }
     if (hasCheckpoint && path.startsWith(sendBase + '/')) {
       window.fixtureSendReads.push(path);
       const known = sessionStorage.getItem('fixture-late-send-proof');
       return known && (path === sendBase + '/' + fixtureJobId ||
         path === sendBase + '/' + sessionStorage.getItem('fixture-late-send-key'))
         ? Response.json({jobId:fixtureJobId,state:known})
         : Response.json({error:'not_found'},{status:404});
     }
     const fixture = {
       '/api/account/session':{email,isSuperAdmin:true},
       '/api/integrations/nylas/mail/accounts':{accounts:[{id:'a'.repeat(64),email:'mailbox@example.test',provider:'google',canWrite:hasProvider || hasCheckpoint}]},
       [drafts]: { drafts: [JSON.parse(sessionStorage.getItem(providerKey) || 'null')].filter(Boolean), nextCursor: null },
       '/api/integrations/nylas/mail/inbox':{threads:[],nextCursor:null},
       '/api/integrations/nylas/mail/unread-count':{unreadCount:0},
       '/api/integrations/nylas/mail/total-count':{totalCount:0},
     };
     return Promise.resolve(Object.hasOwn(fixture,path) ? Response.json(fixture[path]) :
       Response.json({error:'fixture_not_found'},{status:404}));
   };
 }`,
  });
  const check = async (expression) => {
    for (let n = 0; n < 85; n++) {
      if (await evaluate(expression).catch(() => false)) return;
      await wait(100);
    }
    throw Error(
      'Not observed: ' +
        expression +
        ' / ' +
        (await evaluate('document.body.innerText.slice(0,1100)')),
    );
  };
  const byText = (label, selector = 'button') =>
    `[...document.querySelectorAll(${JSON.stringify(selector)})].find(el=>el.textContent.trim()===${JSON.stringify(label)})`;
  const click = async (expr) => {
    await check('!!(' + expr + ')');
    await evaluate('(' + expr + ').click()');
  };
  await call('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await call('Page.navigate', { url: new URL('/app/mail', origin).href });
  const nav = (label) =>
    `[...document.querySelectorAll('nav[aria-label=邮箱导航] button')].find(el=>el.querySelector('.workspace-nav-label')?.textContent===${JSON.stringify(label)})`;
  await check('!!(' + nav('所有邮件') + ')');
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('nav[aria-label=邮箱导航] .workspace-nav-label')]
    .map(el => el.textContent)`), [
    '重要', '其他', '收藏', '草稿', '已发送', '定时发送', '提醒',
    '所有邮件', '已归档', '垃圾邮件', '废纸篓',
  ]);
  for (const label of [
    '重要',
    '其他',
    '收藏',
    '草稿',
    '已发送',
    '所有邮件',
    '已归档',
    '垃圾邮件',
    '废纸篓',
  ])
    await check('!(' + nav(label) + ').disabled');
  await check('!(' + nav('共享') + ')');
  for (const mode of ['light', 'dark']) {
    await evaluate(`document.documentElement.classList.toggle('dark', ${mode === 'dark'})`);
    for (const label of ['定时发送', '提醒']) {
      const action = nav(label);
      await check(`(${action}).disabled && !(${action}).hasAttribute('data-glide-row')`);
      assert.notEqual(
        await evaluate(`getComputedStyle(${action}).color`),
        await evaluate(`getComputedStyle(${nav('收藏')}).color`),
      );
    }
  }
  await click(byText('写邮件'));
  const input = "document.querySelector('[data-slot=dialog-content] input[placeholder*=主题]')";
  const dialog = "document.querySelector('[data-slot=dialog-content][data-open]')";
  const editSubject = (subject) => evaluate(`{
    const input = ${input};
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(subject)});
    input.dispatchEvent(new Event('input',{bubbles:true}));
  }`);
  const localSubjects = `indexedDB.databases().then(databases =>
    !databases.some(db => db.name === 'getrich-mail-drafts') ? [] : new Promise((resolve, reject) => {
    const request = indexedDB.open('getrich-mail-drafts', 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const rows = db.transaction('drafts', 'readonly').objectStore('drafts').getAll();
      rows.onerror = () => reject(rows.error);
      rows.onsuccess = () => { db.close(); resolve(rows.result.map(row => row.composer.draft.name)); };
    };
  }))`;
  const close = `[...${dialog}.querySelectorAll('button')].find(button => button.getAttribute('aria-label') === '关闭')`;
  await check(`!!${input}`);
  assert.equal(await evaluate(`${dialog}.textContent.includes('保存本地草稿')`), false);
  assert.deepEqual(await evaluate(localSubjects), []);
  await editSubject('初稿');
  await check(`${input}?.value === '初稿' && !${input}.disabled && ${dialog}.hasAttribute('data-open')`);
  await check(`(${localSubjects}).then(names => names.join() === '初稿')`);
  await editSubject('本地草稿回归');
  if (withProvider) {
    await check(`document.body.innerText.includes('草稿已同步') &&
      JSON.parse(sessionStorage.getItem('fixture-provider-draft:draft-owner@example.test') || 'null')?.content.subject === '本地草稿回归'`);
  }
  await click(close);
  await check("!document.querySelector('[data-slot=dialog-content][data-open]')");
  await click(nav('草稿'));
  await check(
    "location.search === '?tab=drafts' && document.body.innerText.includes('本地草稿回归')",
  );
  if (withProvider || withCheckpoint) {
    assert.ok((await evaluate('window.mailFixtureWrites')).every((path) => path === '/api/integrations/nylas/mail/drafts/save'));
  } else assert.deepEqual(await evaluate('window.mailFixtureWrites'), []);
  await call('Page.reload');
  await check(
    "location.search === '?tab=drafts' && document.body.innerText.includes('本地草稿回归')",
  );
  await click("document.querySelector('[data-mail-row-key][aria-label$=本地草稿回归]')");
  await check(
    "document.querySelector('[data-slot=dialog-content] input[placeholder*=主题]')?.value==='本地草稿回归'",
  );
  if (withProvider || withCheckpoint) {
    assert.ok((await evaluate('window.mailFixtureWrites')).every((path) => path === '/api/integrations/nylas/mail/drafts/save'));
  } else assert.deepEqual(await evaluate('window.mailFixtureWrites'), []);
  if (withProvider) {
    await editSubject('断网草稿');
    await check(`document.body.innerText.includes('已保存到本机，未能同步到邮箱')`);
    await click(close);
    await check(`document.body.innerText.includes('断网草稿')`);
    assert.equal(await evaluate(`document.querySelectorAll('[data-mail-row-key]').length`), 1);
  }
  const mutateDraft = (mutations) => `new Promise((resolve, reject) => {
    const open = indexedDB.open('getrich-mail-drafts', 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const transaction = db.transaction('drafts', 'readwrite');
      const cursor = transaction.objectStore('drafts').openCursor();
      cursor.onsuccess = () => {
        const pointer = cursor.result;
        if (!pointer) return;
        const row = pointer.value;
        ${mutations}
        pointer.update(row);
      };
      transaction.oncomplete = () => { db.close(); resolve(true); };
      transaction.onabort = () => { db.close(); reject(transaction.error); };
    };
  })`;
  if (!withProvider && !withCheckpoint) {
    // A real second Chromium page shares the same IndexedDB database, but
    // does not share the first editor's in-memory state.
    const otherPage = await fetch('http://127.0.0.1:' + dev + '/json/new?' + encodeURIComponent(new URL('/robots.txt', origin)), { method: 'PUT' }).then((response) => response.json());
    const otherSocket = new WebSocket(otherPage.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      otherSocket.addEventListener('open', resolve, { once: true });
      otherSocket.addEventListener('error', reject, { once: true });
    });
    try {
      const result = await new Promise((resolve) => {
        otherSocket.addEventListener('message', (evt) => resolve(JSON.parse(evt.data)), { once: true });
        otherSocket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {
          expression: mutateDraft("row.updatedAt += 1; row.composer.draft.name = '另一个窗口修改';"),
          awaitPromise: true, returnByValue: true,
        } }));
      });
      assert.equal(result.result?.result?.value, true, JSON.stringify(result));
    } finally {
      otherSocket.close();
      await fetch('http://127.0.0.1:' + dev + '/json/close/' + otherPage.id);
    }
    await editSubject('旧窗口不应覆盖');
    await check(`document.body.innerText.includes('本机草稿已在别处更改')`);
    assert.deepEqual(await evaluate(localSubjects), ['另一个窗口修改']);
    await click(close);
    await check(`document.body.innerText.includes('本次修改未保存')`);
    await click(close);
  }
  if (withCheckpoint) {
    await click(close);
    await check("!document.querySelector('[data-slot=dialog-content][data-open]')");
    const stamp = Date.now() + '.';
    const request = stamp + '90000000-0000-4000-8000-000000000002';
    const lateRequest = stamp + '90000000-0000-4000-8000-000000000003';
    const checkpoint = (key) => `row.updatedAt += 1; row.composer.retryPayload = { requestKey: ${JSON.stringify(key)} };
      row.composer.sendError = '发送结果待确认。';`;
    await evaluate(mutateDraft(checkpoint(request)));
    await call('Page.reload');
    await click("document.querySelector('[data-mail-row-key][aria-label$=本地草稿回归]')");
    await click(byText('查看发送状态'));
    await check(`document.body.innerText.includes('原发送未进入发送队列') && !${input}.disabled`);
    const writePaths = await evaluate('window.mailFixtureWrites');
    assert.equal(writePaths.filter((path) => path.endsWith('/release')).length, 1);
    assert.ok(!writePaths.some((path) => path.endsWith('/mail/send')), 'Recovery must not submit a new send');
    await click(close);
    await check("!document.querySelector('[data-slot=dialog-content][data-open]')");
    await evaluate(mutateDraft(checkpoint(lateRequest)));
    await evaluate(mutateDraft(`const other = structuredClone(row);
      other.id = '00000000-0000-4000-8000-000000000001';
      other.composer.localDraftId = other.id;
      other.composer.draft.name = '另一封待确认草稿';
      other.composer.retryPayload.requestKey = ${JSON.stringify(stamp + '90000000-0000-4000-8000-000000000004')};
      transaction.objectStore('drafts').put(other, [...pointer.key.slice(0, 2), other.id]);`));
    await evaluate(`sessionStorage.setItem('fixture-late-send-key',${JSON.stringify(lateRequest)});
      sessionStorage.setItem('fixture-late-send-proof','unconfirmed')`);
    await call('Page.reload');
    await check(`document.body.innerText.includes('本地草稿回归') && !!document.querySelector('[aria-label^="发送记录"]')`);
    await click(`document.querySelector('[aria-label^="发送记录"]')`);
    await check(`document.body.innerText.includes('发送结果待核对')`);
    await evaluate("sessionStorage.setItem('fixture-late-send-proof','sent')");
    await check(`(${localSubjects}).then(names => names.join() === '另一封待确认草稿')`);
    assert.ok(!(await evaluate('window.mailFixtureWrites')).some((path) => path.endsWith('/mail/send')));
    console.log('Passed: 404 checked with durable release, original editable draft returned without POST send, and late positive Outbox evidence cleared exact local checkpoint without touching Nylas drafts.');
  } else {
  await evaluate(
    "sessionStorage.setItem('mail-draft-fixture-owner','different-owner@example.test')",
  );
  await call('Page.reload');
  const isolatedDrafts = `location.search === '?tab=drafts' &&
    document.querySelector('[aria-label="草稿"]')?.innerText.includes('暂无草稿') &&
    !document.body.innerText.includes('本地草稿回归')`;
  await check(isolatedDrafts);
  assert.deepEqual(await evaluate(localSubjects), [withProvider ? '断网草稿' : '另一个窗口修改']);
  await call('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await check(isolatedDrafts);
  if (withProvider || withCheckpoint) {
    assert.ok((await evaluate('window.mailFixtureWrites')).every((path) => path === '/api/integrations/nylas/mail/drafts/save'));
  } else assert.deepEqual(await evaluate('window.mailFixtureWrites'), []);
  await call('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await evaluate("sessionStorage.setItem('mail-draft-fixture-mode','example')");
  await call('Page.navigate', { url: new URL('/app/mail', origin).href });
  await check(`(${nav('定时发送')}).disabled && (${nav('提醒')}).disabled && !(${nav('共享')})`);
  console.log(
    withProvider
      ? 'Passed: IndexedDB before provider confirmation; confirmed provider autosave, deduplicated draft row and local fallback on provider failure, no sends.'
      : 'Passed: preserved sidebar, no manual draft button, nonblocking autosave, flush on close, reload, account isolation and narrow screen; no provider writes.',
  );
  }
} finally {
  ws?.close();
  chrome.kill();
  await wait(250);
  await rm(folder, { recursive: true, force: true }).catch(() => {});
}
