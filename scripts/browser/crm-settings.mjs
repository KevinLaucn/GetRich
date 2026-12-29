import { navigateDocument } from './document-ready.mjs';
import { startIsolatedChromium } from './isolated-chromium.mjs';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

// Default uses the browser store. Only the disposable PostgreSQL test opts into native HTTP.
const nativeHttp = process.argv[2] === '--native-http';
const origin = nativeHttp
  ? process.argv[3]
  : (process.env.GETRICH_PREVIEW_URL || 'http://localhost:4178').replace(/\/$/, '');
if (nativeHttp) assert.match(origin, /^http:\/\/127\.0\.0\.1:\d{4,5}$/);
let browser;
async function run() {
  browser = await startIsolatedChromium({ prefix: 'getrich-crm-' });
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
  await call('Network.enable');
  await call('Network.setBlockedURLs', {
    urls: nativeHttp ? ['https://*/*'] : [origin + '/api/*', 'https://*/*'],
  });
  ws.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.method !== 'Fetch.requestPaused') return;
    const { requestId, request } = message.params;
    const url = new URL(request.url);
    const localAsset = url.origin === origin && (nativeHttp || !url.pathname.startsWith('/api/'));
    ws.send(
      JSON.stringify({
        id: ++id,
        method: localAsset ? 'Fetch.continueRequest' : 'Fetch.failRequest',
        params: localAsset ? { requestId } : { requestId, errorReason: 'BlockedByClient' },
      }),
    );
  });
  await call('Fetch.enable', { patterns: [{ urlPattern: 'http://*' }] });

  const button = (name, scope = 'document') =>
    '[...' +
    scope +
    '.querySelectorAll("button")].find(x=>x.textContent.trim()===' +
    JSON.stringify(name) +
    ')';
  if (nativeHttp) {
    const target = process.argv[4];
    assert.match(target, /^[a-zA-Z0-9_-]+$/);
    const resize = async (width, height) => {
      await call('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await wait(300);
    };
    await resize(1440, 860);
    await navigateDocument(call, evaluate, origin + '/sign-in');
    assert.equal(await evaluate('location.origin'), origin);
    assert.equal(
      await evaluate(`fetch('/api/account/login', {
      method:'POST', headers:{'content-type':'application/json'},
      body: JSON.stringify({ email:'admin@example.test', password:'correct-horse-battery-staple' })
    }).then(r=>r.status)`),
      200,
    );
    await evaluate(
      `localStorage.setItem('fcj-account-profile:admin@example.test', JSON.stringify({dataSource:'live'}))`,
    );
    await navigateDocument(call, evaluate, origin + '/app/settings/crm');
    const labels = 'document.querySelector("[aria-label=管理标签]")';
    const sources = 'document.querySelector("[aria-label=管理客户来源]")';
    const dialog = 'document.querySelector("[role=dialog][data-open]")';
    await check(sources + '?.disabled === false && ' + labels + '?.disabled === false');
    await resize(1016, 630);
    assert.ok(
      await evaluate(`(() => {
      const a = ${labels}.getBoundingClientRect(), b = ${sources}.getBoundingClientRect();
      return a.left === b.left && a.right === b.right && document.documentElement.scrollWidth <= innerWidth;
    })()`),
      'contact management actions share a right-aligned column',
    );
    await evaluate(sources + '.click()');
    await check(
      dialog +
        '?.innerText.includes("Prints Studio") && ' +
        dialog +
        '?.innerText.includes("独立站实时聊天")',
    );
    assert.ok(await evaluate('!document.querySelector("[aria-label=Etsy的更多操作]")'));
    await resize(820, 520);
    await evaluate(button('添加来源', dialog) + '.click()');
    await check('!!document.querySelector("[aria-label=来源名称]")');
    await input('[aria-label=来源名称]', '展会扫码');
    await evaluate(button('保存', dialog) + '.click()');
    await check('!' + dialog + ' && document.body.innerText.includes("展会扫码")');
    await evaluate(labels + '.click()');
    await check('!!' + dialog + ' && !!' + button('添加标签', dialog));
    await evaluate(button('添加标签', dialog) + '.click()');
    await check('!!document.querySelector("[aria-label=标签名称]")');
    await input('[aria-label=标签名称]', '展会意向');
    await evaluate('document.querySelector("[aria-label=确认名称]").click()');
    await check(dialog + '?.innerText.includes("展会意向")');
    await evaluate(button('保存', dialog) + '.click()');
    await check('!' + dialog + ' && document.body.innerText.includes("展会意向")');
    await navigateDocument(call, evaluate, origin + '/app/settings/crm');
    await check(
      'document.body.innerText.includes("展会扫码") && document.body.innerText.includes("展会意向")',
    );
    console.log(
      'CRM native HTTP: integration sources, manual source and label saved and reloaded.',
    );
    await resize(1440, 860);
    await navigateDocument(call, evaluate, origin + '/app/contacts');
    const pending = 'document.querySelector("[data-workspace-row=pending]")';
    const row =
      '[...document.querySelectorAll("tbody tr[data-row-id]")].find(r=>r.innerText.includes("目录联调客户"))';
    await check('!!' + row + ' && ' + pending + '?.innerText.includes("1")');
    await evaluate(pending + '.click()');
    await check(pending + '?.getAttribute("aria-current")==="page" && !!' + row);
    for (const width of [1024, 820, 624]) {
      await resize(width, 680);
      assert.ok(
        await evaluate(`(() => {
        const grid = document.querySelector('.workspace-data-grid');
        return grid.clientWidth > 0 && grid.scrollWidth <= grid.clientWidth && document.documentElement.scrollWidth === innerWidth;
      })()`),
        'directory fits ' + width,
      );
    }
    await evaluate(row + '.click()');
    const detail = origin + '/app/contacts/' + target;
    await check(
      `location.href === "${detail}" && document.body.innerText.includes("核对联调样品")`,
    );
    await evaluate('document.querySelector("[aria-label=标星客户]").click()');
    await check('!!document.querySelector("[aria-label=取消星标]")');
    await evaluate('document.querySelector("[role=tabpanel] [role=checkbox]").click()');
    await check('document.body.innerText.includes("暂无待办任务")');
    await evaluate(button('资料') + '.click()');
    await check('!!' + button('添加备注'));
    await evaluate(button('添加备注') + '.click()');
    await check('!!document.querySelector("[aria-label=联系人备注]")');
    await evaluate(`(() => {
      const field = document.querySelector('[aria-label=联系人备注]');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, '联调保存备注');
      field.dispatchEvent(new Event('input', {bubbles:true}));
    })()`);
    await evaluate(button('保存备注') + '.click()');
    await check('!!' + button('联调保存备注'));
    const tab = async (label) => {
      const selector = `[...document.querySelectorAll('[role=tab]')].find(t => t.innerText.startsWith("${label}"))`;
      await evaluate(selector + '.click()');
      await check(selector + '?.getAttribute("aria-selected")==="true"');
    };
    await tab('邮件');
    await check('document.body.innerText.includes("暂无与该客户关联邮箱匹配的往来邮件")');
    await tab('文件');
    await check('document.body.innerText.includes("directory-fixture.txt")');
    await tab('任务');
    await check(
      'document.body.innerText.includes("核对联调样品") && !!document.querySelector(\'[role=tabpanel] [role=checkbox][aria-checked="true"]\')',
    );
    await tab('概览');
    await check('document.body.innerText.includes("暂无待办任务")');
    await evaluate(
      button('新建任务', "document.querySelector('[role=tabpanel]:not([hidden])')") + '.click()',
    );
    await check('!!document.querySelector("[aria-label=任务标题]")');
    await tab('概览');
    await evaluate(button('编辑资料') + '.click()');
    await check(
      '!!document.querySelector("#customer-name") && !' + button('保存联系人') + '?.disabled',
    );
    await input('#customer-name', '目录联调客户（修订）');
    await evaluate(button('保存联系人') + '.click()');
    await check(
      '!document.querySelector("#customer-name") && document.body.innerText.includes("目录联调客户（修订）")',
    );
    await resize(1440, 860);
    await navigateDocument(call, evaluate, detail);
    await check(
      '!!' + button('联调保存备注') + ' && !!document.querySelector("[aria-label=取消星标]")',
    );
    assert.ok(
      await evaluate(`(() => {
      const frames = [...document.querySelectorAll('[role=tabpanel] [data-slot=frame]')];
      const first = frames[0].getBoundingClientRect();
      const right = frames.find(e => e.getBoundingClientRect().left > first.right);
      const panelTop = e => e.querySelector('[data-slot=frame-panel]').getBoundingClientRect().top;
      return right && right.getBoundingClientRect().top === first.top && panelTop(right) === panelTop(frames[0]);
    })()`),
      'detail columns share one top edge',
    );
    await evaluate(button('返回客户列表') + '.click()');
    await check('!!' + row + ' && ' + pending + '?.innerText.includes("0")');
    await evaluate(pending + '.click()');
    await check(pending + '?.getAttribute("aria-current")==="page" && !' + row);
    console.log(
      'CRM native HTTP: directory, pending filter, responsive detail, mail, file, task completion, edit, star and note persisted.',
    );
    return;
  }

  await call('Page.addScriptToEvaluateOnNewDocument', {
    source: `{
      const email='crm@example.test';
      sessionStorage.setItem('fcj-demo-session-v1', JSON.stringify({email}));
      localStorage.setItem('fcj-account-profile:'+email, JSON.stringify({dataSource:'live'}));
      const key='fcj-crm-live-v1:'+encodeURIComponent(email);
      if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({
         sources:[{id:'s1',name:'CRM原来源'}], levels:[{id:'l1',name:'CRM原等级'}],
         contacts:[{id:'r1',type:'contact',name:'CRM验证客户',sourceId:'s1',levelId:'l1',contact:'person@example.test',
           identities:[
             {id:'e',channel:'email',externalValue:'person@example.test',isPrimary:true,linkSource:'manual'},
             {id:'w',channel:'whatsapp',externalValue:'+12025550123',displayName:'样品电话',linkSource:'manual'}
           ]}],companies:[]}));
      const native=window.fetch;
      window.fetch=(uri,init)=>{
        const target = typeof uri === 'string' ? uri : uri instanceof Request ? uri.url : uri instanceof URL ? uri.href : String(uri);
        const pathname=new URL(target,location.origin).pathname;
        if(pathname==='/api/account/session') return Promise.resolve(Response.json({email,isSuperAdmin:true}));
        if(pathname.startsWith('/api/')) return Promise.resolve(Response.json({error:'not_available'},{status:404}));
        return native(uri,init);
      };
    }`,
  });
  async function check(expression) {
    for (let i = 0; i < 100; i++) {
      if (await evaluate(expression).catch(() => false)) return;
      await wait(60);
    }
    throw Error(
      'Not observed: ' +
        expression +
        ' / ' +
        (await evaluate('document.body.innerText')).slice(-2500),
    );
  }
  async function input(sel, val) {
    await evaluate(
      '(()=>{const x=document.querySelector(' +
        JSON.stringify(sel) +
        ');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(x,' +
        JSON.stringify(val) +
        ');x.dispatchEvent(new Event("input",{bubbles:true}));})()',
    );
  }
  await call('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await call('Page.navigate', { url: origin + '/app/settings/crm' });
  await check('!!document.querySelector(\'[aria-label="管理客户来源"]\')');
  assert.ok(
    await evaluate(
      '!document.body.innerText.includes("未接入") && !!document.querySelector("[aria-label=管理标签]")',
    ),
  );
  await evaluate('document.querySelector(\'[aria-label="管理客户来源"]\').click()');
  await check("!!document.querySelector('[role=dialog][data-open]')");
  await evaluate('document.querySelector("[aria-label=CRM原来源的更多操作]").click()');
  await check(
    'document.querySelector("[aria-label=CRM原来源仍有客户使用，不能删除]")?.getAttribute("aria-disabled")==="true"',
  );
  await evaluate('document.querySelector(\'[aria-label="重命名CRM原来源"]\').click()');
  await input('[aria-label="来源名称"]', 'CRM修订来源');
  await evaluate(button('保存') + '.click()');
  await check(
    '!document.querySelector(\'[role=dialog][data-open]\') && document.body.innerText.includes("CRM修订来源")',
  );
  const beforeReload = await evaluate('performance.timeOrigin');
  await call('Page.reload');
  await check(
    `performance.timeOrigin !== ${beforeReload} && document.body.innerText.includes("CRM修订来源")`,
  );
  await evaluate(
    "window.dispatchEvent(new KeyboardEvent('keydown',{key:'k',code:'KeyK',bubbles:true,ctrlKey:true,metaKey:true}))",
  );
  await check('!!document.querySelector(\'[aria-label="搜索工作台"]\')');
  await input('[aria-label="搜索工作台"]', 'person@example.test');
  await check('document.body.innerText.includes("CRM验证客户")');
  await evaluate(
    '[...document.querySelectorAll(".search-results button")].find(x=>x.textContent.includes("CRM验证客户")).click()',
  );
  await check(
    'location.pathname==="/app/contacts/r1" && document.body.innerText.includes("CRM修订来源")',
  );
  assert.ok(await evaluate('!!' + button('编辑资料')));
  await evaluate(button('返回客户列表') + '.click()');
  await check(
    'location.pathname==="/app/contacts" && !!document.querySelector(\'[aria-label="客户侧栏"] .workspace-nav-row\')',
  );
  assert.ok(
    await evaluate(`(() => {
    const rows = [...document.querySelectorAll('[aria-label="客户侧栏"] .workspace-nav-row')];
    return rows.length > 0 && rows.every(row => row.querySelector('.workspace-nav-count')?.dataset.badgeVariant === 'outline');
  })()`),
    'Contact directory uses the shared outlined counters, including zero counts',
  );
  await call('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await evaluate('document.documentElement.classList.add("dark")');
  async function openContactEditor() {
    await evaluate(
      "window.dispatchEvent(new KeyboardEvent('keydown',{key:'k',code:'KeyK',bubbles:true,ctrlKey:true,metaKey:true}))",
    );
    await check('!!document.querySelector(\'[aria-label="搜索工作台"]\')');
    await input('[aria-label="搜索工作台"]', 'CRM验证客户');
    await check('!!document.querySelector(".search-results button")');
    await evaluate('document.querySelector(".search-results button").click()');
    await check('location.pathname==="/app/contacts/r1" && !!' + button('编辑资料'));
    await evaluate(button('编辑资料') + '.click()');
    await check('!!document.querySelector("#customer-name")');
  }
  await openContactEditor();
  await input('#customer-name', '本页未保存的名称');
  // Simulate the storage event delivered after another tab saves the same contact.
  const key = 'fcj-crm-live-v1:' + encodeURIComponent('crm@example.test');
  const updateOtherTabNote = (note) =>
    evaluate(`(() => {
    const key = ${JSON.stringify(key)};
    const oldValue = localStorage.getItem(key);
    const crm = JSON.parse(oldValue);
    crm.contacts[0].note = ${JSON.stringify(note)};
    const newValue = JSON.stringify(crm);
    localStorage.setItem(key, newValue);
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue, storageArea: localStorage }));
  })()`);
  await updateOtherTabNote('来自另一页的备注');
  await evaluate(button('保存联系人') + '.click()');
  const contact = `JSON.parse(localStorage.getItem(${JSON.stringify(key)})).contacts[0]`;
  assert.equal(await evaluate(contact + '.note'), '来自另一页的备注');
  await check('document.body.innerText.includes("客户资料已更新")');
  assert.equal(
    await evaluate('document.querySelector("#customer-name").value'),
    '本页未保存的名称',
  );
  await evaluate(
    button('取消', 'document.querySelector("[role=dialog]:has(#customer-name)")') + '.click()',
  );
  await check('!document.querySelector("#customer-name")');
  await openContactEditor();
  assert.equal(
    await evaluate('document.querySelector("#customer-note").value'),
    '来自另一页的备注',
  );
  await input('#customer-name', '重新打开后修改');
  await evaluate(button('保存联系人') + '.click()');
  await check('!document.querySelector("#customer-name")');
  assert.equal(await evaluate(contact + '.name'), '重新打开后修改');
  assert.equal(await evaluate(contact + '.note'), '来自另一页的备注');
  await evaluate(button('资料') + '.click()');
  await check('!!' + button('编辑'));
  assert.ok(
    await evaluate('!!document.querySelector(\'[aria-label="复制WhatsApp +12025550123"]\')'),
    'manual contact methods copy the actual number, not its alias',
  );
  await evaluate(button('编辑') + '.click()');
  const noteField = 'document.querySelector("[aria-label=联系人备注]")';
  await check('!!' + noteField);
  await updateOtherTabNote('另一页刚更新的备注');
  await evaluate(button('保存备注') + '.click()');
  await check('document.body.innerText.includes("备注已在其他窗口更新")');
  assert.equal(await evaluate(contact + '.note'), '另一页刚更新的备注');
  assert.equal(await evaluate(noteField + '.value'), '来自另一页的备注');
  console.log(
    'CRM fixture: source renaming persists across refresh, referenced deletion is disabled, contact search opens editable live-data sheet on desktop and narrow repeat selection.',
  );
}
try {
  await run();
} finally {
  await browser?.close();
}
