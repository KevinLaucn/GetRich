// End-to-end outbox recovery using a local candidate image and an isolated mock provider.
// Run from repository root: node scripts/check-mail-container-recovery.mjs LOCAL_IMAGE
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { gmailOAuthFinishPath } from './browser/gmail-oauth-bridge.mjs';

const image = process.argv[2];
if (!image || image.startsWith('-')) {
  throw new Error('Usage: node scripts/check-mail-container-recovery.mjs LOCAL_IMAGE');
}
const project = 'getrich-pause-e2e-' + randomBytes(6).toString('hex');
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([k]) =>
      !/^(GETRICH_|FACAI_|POSTGRES_|DATABASE_|GMAIL_|GOOGLE_|ZERNIO_|COMPOSE_|DOCKER_HOST$|DOCKER_CONTEXT$|PORT$)/.test(
        k,
      ),
  ),
);
const docker = (...args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
  }).trim();
assert.match(
  docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'),
  /^(unix|npipe):\/\//,
  'Use a local Docker engine for this isolated fault test',
);
docker('image', 'inspect', image);
// Use the same immutable Node fixture image as the HTTPS smoke gate.
// CI loads the candidate locally but may not have a mutable node:22 tag.
const mockImage = readFileSync('Dockerfile', 'utf8').match(/^FROM .* (node:[^\s]+@sha256:[a-f0-9]{64}) AS frontend-build$/m)?.[1];
assert.ok(mockImage, 'Expected pinned Node fixture image in Dockerfile');
try {
  docker('image', 'inspect', mockImage);
} catch {
  docker('pull', mockImage);
}
const dir = mkdtempSync(join(tmpdir(), project + '.'));
const compose = (...args) => docker('compose', '-p', project, '--project-directory', dir, ...args);
const put = (name, txt) => writeFileSync(dir + '/' + name, txt, { mode: 0o600 });
const pg = (sql) =>
  compose(
    'exec',
    '-T',
    'postgres',
    'psql',
    '-XAt',
    '-U',
    'facai_owner',
    '-d',
    'facai',
    '-v',
    'ON_ERROR_STOP=1',
    '-c',
    sql,
  );
const port = await new Promise((resolve, reject) => {
  const s = createServer().once('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});
assert.notEqual(port, 4178);
const origin = 'http://127.0.0.1:' + port;
let cookie = '';
let started = false;
const actor = 'fixture-admin@example.test',
  pass = randomBytes(24).toString('base64url');
const grant = 'gmail:sender@example.test',
  app = 'fixture-application';
const ep = '/api/mail';
const admin = '/api/integrations/gmail';
const json = async (method, url, payload, ok = 200) => {
  const r = await fetch(origin + url, {
    method,
    headers: {
      Origin: origin,
      'Sec-Fetch-Site': 'same-origin',
      'X-GetRich-Mail-Send-Protocol': '2',
      Referer: origin + '/app/mail',
      'Content-Type': 'application/json',
      // Container replacement invalidates pooled sockets; fixture requests
      // must connect to the actual replacement, never retry a write blindly.
      Connection: 'close',
      ...(cookie ? { Cookie: cookie } : {}),
    },
    ...(payload ? { body: JSON.stringify(payload) } : {}),
    signal: AbortSignal.timeout(8000),
  });
  const data = await r.json();
  assert.ok(
    [ok].flat().includes(r.status),
    JSON.stringify({ method, url, status: r.status, error: data.error }),
  );
  const cookies = r.headers.getSetCookie().map(value => value.split(';')[0]);
  return { data, cookie: cookies[0], cookies };
};
const login = async () => {
  const res = await json('POST', '/api/account/login', { email: actor, password: pass });
  cookie = res.cookie;
  assert.ok(cookie);
};
const mock = (name) =>
  compose(
    'exec',
    '-T',
    'mock',
    'node',
    '-e',
    `fetch('http://127.0.0.1:9033/count?subject='+encodeURIComponent(${JSON.stringify(name)})).then(r=>r.text()).then(console.log)`,
  );
const submit = async (subject, delay, account, requestKey = `${Date.now()}.${randomUUID()}`) => {
  const payload = {
    kind: 'new',
    subject,
    body: 'Synthetic test only.',
    to: [{ email: 'recipient@example.test' }],
    requestKey,
    delaySeconds: delay,
  };
  const { data } = await json('POST', ep + '/send?account=' + account, payload, [200, 202]);
  assert.equal(data.state, 'pending');
  assert.ok(
    Number.isFinite(Date.parse(data.undoUntil)),
    'Current client protocol should return undoUntil',
  );
  assert.match(data.jobId, /^[0-9a-f-]+$/);
  return { data, requestKey, payload };
};
const status = async (id, expect) => {
  for (let i = 0; i < 40; i++) {
    const r = pg(`SELECT status || ':' || attempts FROM facai.background_jobs WHERE id='${id}'`);
    if (r === expect) return;
    await sleep(175);
  }
  assert.equal(
    pg(`SELECT status || ':' || attempts FROM facai.background_jobs WHERE id='${id}'`),
    expect,
  );
};
const untilValue = async (message, timeoutMs, check) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      // Only read-only polls use this helper. A restart can race a read
      // socket; wait for the verified result, not for an arbitrary success.
      if (!['ECONNRESET', 'ECONNREFUSED', 'UND_ERR_SOCKET'].includes(error?.cause?.code)) throw error;
    }
    await sleep(300);
  }
  assert.fail(message);
};
try {
  const base = readFileSync('docker-compose.example.yml', 'utf8')
    .replace(
      '  redis:\n',
      `  mock:\n    image: ${mockImage}\n    command: [node, /fixture.mjs]\n    volumes:\n      - './mock.mjs:/fixture.mjs:ro'\n    networks: [database]\n  redis:\n`,
    )
    .replace(
      '      GETRICH_RUNTIME: docker',
      '      GETRICH_RUNTIME: docker\n      GETRICH_ISOLATED_TEST_MODE: 1\n      GETRICH_TEST_GMAIL_API_ORIGIN: http://mock:9033',
    );
  assert.ok(
    base.includes('GETRICH_TEST_GMAIL_API_ORIGIN: http://mock:9033') &&
      base.includes(`    image: ${mockImage}`),
    'Production Compose structure changed; update the test-only mock injection',
  );
  put('docker-compose.yml', base);
  put(
    'mock.mjs',
    `
import http from 'node:http';
const counts=new Map();
const sentMsgs=[];
let bodyAvailable=false;
http.createServer(async(req,res)=>{
  const u=new URL(req.url,'http://mock:9033');
  let body={}, code=200;
  if(u.pathname==='/count'){res.writeHead(200);res.end(String(counts.get(u.searchParams.get('subject'))||0));return;}
  if(u.pathname==='/enable-body'&&req.method==='POST'){bodyAvailable=true;res.writeHead(204);res.end();return;}
  if(u.pathname==='/token'&&req.method==='POST'){
    body={access_token:'mock-access-token',refresh_token:'mock-refresh-token',expires_in:3600,scope:'https://www.googleapis.com/auth/gmail.modify openid email',token_type:'Bearer'};
  }else if(u.pathname==='/gmail/v1/users/me/profile'){
    body={emailAddress:'sender@example.test',historyId:'100',messagesTotal:1,threadsTotal:1};
  }else if(u.pathname==='/oauth2/v3/userinfo'){
    body={sub:'sub-recovery-1',email:'sender@example.test',name:'Sender',email_verified:true};
  }else if(u.pathname==='/gmail/v1/users/me/messages/send'&&req.method==='POST'){
    let raw=''; for await(const c of req) raw+=c;
    const m=JSON.parse(raw);
    const mime=Buffer.from(m.raw||'','base64url').toString('utf8');
    const subj=(mime.match(/^Subject:\\s*(.+)$/mi)?.[1]||'').trim();
    const msgid=(mime.match(/^Message-ID:\\s*<?([^>\\r\\n]+)>?/mi)?.[1]||'').trim();
    if(!mime.includes('recipient@example.test')){code=400;body={error:{message:'invalid'}};}
    else{
      const count=(counts.get(subj)||0)+1;counts.set(subj,count);
      const id='sent-'+subj;
      sentMsgs.push({id,threadId:'thread-'+subj,labelIds:['SENT'],rfc_message_id:msgid,internalDate:String(Date.now()),historyId:'104'});
      body={id,threadId:'thread-'+subj,labelIds:['SENT']};
    }
  }else if(u.pathname==='/gmail/v1/users/me/messages'){
    const q=u.searchParams.get('q')||'';
    if(q.startsWith('rfc822msgid:')){
      const target=q.replace(/^rfc822msgid:<?|>?$/g,'');
      body={messages:sentMsgs.filter(m=>m.rfc_message_id===target).map(m=>({id:m.id,threadId:m.threadId}))};
    }else{
      body={messages:[{id:'repair-inbound',threadId:'repair-thread'},{id:'healthy-inbound',threadId:'healthy-thread'}]};
    }
  }else if(u.pathname==='/gmail/v1/users/me/history'){
    body={historyId:'105',history:Number(u.searchParams.get('startHistoryId')||0)>=105?[]:[{id:'105',messagesAdded:[{message:{id:'repair-inbound',threadId:'repair-thread'}},{message:{id:'healthy-inbound',threadId:'healthy-thread'}}]}]};
  }else if(u.pathname==='/gmail/v1/users/me/messages/repair-inbound'){
    if(bodyAvailable){
      body={id:'repair-inbound',threadId:'repair-thread',labelIds:['INBOX','UNREAD'],internalDate:String(Date.now()),historyId:'105',
        payload:{mimeType:'text/html',headers:[{name:'Message-ID',value:'<repair@example.test>'},{name:'From',value:'outside@example.test'},{name:'To',value:'sender@example.test'},{name:'Subject',value:'Synthetic repair only'}],
          body:{data:Buffer.from('<p>Synthetic body now available</p>').toString('base64url')}}};
    }else{
      code=503;body={error:{message:'Try again'}};
    }
  }else if(u.pathname==='/gmail/v1/users/me/messages/healthy-inbound'){
    body={id:'healthy-inbound',threadId:'healthy-thread',labelIds:['INBOX','UNREAD'],internalDate:String(Date.now()),historyId:'105',
      payload:{mimeType:'text/plain',headers:[{name:'Message-ID',value:'<healthy@example.test>'},{name:'From',value:'outside@example.test'},{name:'To',value:'sender@example.test'},{name:'Subject',value:'Healthy message after bad message'}],
        body:{data:Buffer.from('Healthy message available').toString('base64url')}}};
  }else if(u.pathname.startsWith('/gmail/v1/users/me/messages/')){
    const id=u.pathname.split('/').pop();
    const found=sentMsgs.find(m=>m.id===id);
    if(found){
      body={...found,payload:{headers:[{name:'Message-ID',value:'<'+found.rfc_message_id+'>'}]}};
    }else{code=404;body={error:{message:'not found'}};}
  }
  res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(body));
}).listen(9033,'0.0.0.0');
`,
  );
  const entries = Object.fromEntries(
    docker(
      'run',
      '--rm',
      '--pull',
      'never',
      '--network',
      'none',
      image,
      '/usr/local/bin/getrich-app',
      '--generate-deployment-secrets',
    )
      .split('\n')
      .map((l) => l.split('=')),
  );
  const verifier = execFileSync(process.execPath, ['scripts/admin-password-verifier.mjs', actor], {
    input: pass,
    encoding: 'utf8',
  }).trim();
  mkdirSync(dir + '/config', { mode: 0o700 });
  put('.env', `GETRICH_IMAGE=${image}\nGETRICH_HOST_PORT=${port}\nGETRICH_REDIS_MODE=hybrid\n`);
  put(
    'config/app.env',
    `GETRICH_ADMIN_EMAIL=${actor}\nGETRICH_ADMIN_VERIFIER=${verifier}\nGETRICH_MASTER_KEY=${entries.GETRICH_MASTER_KEY}\n`,
  );
  put('config/postgres.env', `POSTGRES_PASSWORD=${entries.POSTGRES_PASSWORD}\n`);
  put(
    'config/database-roles.env',
    Object.entries(entries)
      .filter(([k]) => k.endsWith('_DB_PASSWORD'))
      .map(([k, v]) => `${k}=${v}`)
      .join('\n') + '\n',
  );
  started = true;
  console.log('Starting throwaway app + PG + Redis + mock', project);
  compose('up', '-d', '--wait', '--wait-timeout', '85', 'app', 'redis', 'mock');
  await login();
  const { data: setup } = await json('PUT', admin, {
    revision: null,
    clientId: app,
    clientSecret: 'fixture-secret-value',
    pubsubEnabled: false,
    syncEnabled: false,
  });
  const authStart = await json('POST', admin + '/authorize', { returnTo: 'mail' });
  const stateParam = new URL(authStart.data.url).searchParams.get('state');
  assert.equal(authStart.cookies.length, 2, 'Provider authorization must issue both state cookies');
  assert.ok(authStart.cookies.every(value => value.split('=')[1] === stateParam));
  const stateCookies = authStart.cookies.join('; ');
  const callbackPath = admin + '/callback?' + new URLSearchParams({ state: stateParam, code: 'test-code' });
  const bridge = await fetch(origin + callbackPath, {
    headers: { Cookie: stateCookies, 'Sec-Fetch-Site': 'cross-site' },
    redirect: 'manual', signal: AbortSignal.timeout(8000),
  });
  const finishPath = gmailOAuthFinishPath(callbackPath, {
    status: bridge.status, headers: bridge.headers, body: await bridge.text(),
  });
  const cbRes = await fetch(origin + finishPath, {
    headers: { Cookie: cookie + '; ' + stateCookies, 'Sec-Fetch-Site': 'same-origin' },
    redirect: 'manual', signal: AbortSignal.timeout(8000),
  });
  assert.equal(cbRes.status, 302);
  assert.match(cbRes.headers.get('location') || '', /gmail_oauth=connected/);
  const { data: accounts } = await json('GET', ep + '/accounts');
  assert.equal(accounts.accounts.length, 1, JSON.stringify(accounts));
  const account = accounts.accounts[0].id;
  const appId = () => compose('ps', '-q', 'app');
  for (const seconds of [3, 5]) {
    const container = appId();
    const item = await submit('pause-' + seconds, seconds, account);
    const id = item.data.jobId;
    docker('pause', container);
    try {
      assert.ok(
        Date.now() < Date.parse(item.data.undoUntil),
        'App was paused after due time; timing is inconclusive',
      );
      await sleep(Math.max(0, Date.parse(item.data.undoUntil) - Date.now()) + 350);
      assert.equal(mock('pause-' + seconds), '0');
      await status(id, 'pending:0');
    } finally {
      docker('unpause', container);
    }
    await status(id, 'succeeded:1');
    assert.equal(mock('pause-' + seconds), '1');
    const repeat = await json('POST', ep + '/send?account=' + account, item.payload, [200, 202]);
    assert.equal(repeat.data.jobId, id);
    await sleep(1200);
    assert.equal(mock('pause-' + seconds), '1');
    console.log(
      'PASS',
      'app pause/unpause',
      seconds + 's',
      'pending:0 → succeeded:1, mock 0 → 1, HTTP duplicate same job',
    );
  }
  for (const seconds of [3, 5]) {
    const item = await submit('cancel-' + seconds, seconds, account);
    const cancel = await json('POST', ep + '/send/' + item.data.jobId + '/cancel', {});
    assert.equal(cancel.data.cancelled, true);
    await sleep(Math.max(0, Date.parse(item.data.undoUntil) - Date.now()) + 450);
    await status(item.data.jobId, 'cancelled:0');
    assert.equal(mock('cancel-' + seconds), '0');
    console.log('PASS', 'cancel', seconds + 's', 'cancelled:0, mock 0');
  }
  compose('stop', 'redis');
  const previous = appId();
  const item = await submit('kill-off-redis', 5, account);
  docker('kill', previous);
  assert.ok(Date.now() < Date.parse(item.data.undoUntil), 'App stopped after due time');
  await sleep(Math.max(0, Date.parse(item.data.undoUntil) - Date.now()) + 400);
  assert.equal(mock('kill-off-redis'), '0');
  await status(item.data.jobId, 'pending:0');
  compose('up', '-d', '--no-deps', '--force-recreate', '--wait', '--wait-timeout', '50', 'app');
  assert.notEqual(appId(), previous);
  assert.equal(compose('ps', '-q', 'redis'), '');
  await status(item.data.jobId, 'succeeded:1');
  assert.equal(mock('kill-off-redis'), '1');
  for (const seconds of [3, 5]) assert.equal(mock('cancel-' + seconds), '0');
  console.log(
    'PASS',
    'App SIGKILL + replace with Redis stopped',
    'pending:0 → succeeded:1, mock 0 → 1; cancelled jobs stayed at zero',
  );

  // Seed only PostgreSQL while Redis is offline. A future deadline makes the
  // Redis index observable independently of the normal PostgreSQL send scan.
  const rebuildId = randomUUID();
  const dueMs = pg(
    `INSERT INTO facai.background_jobs
       (workspace_id, id, queue, job_type, dedupe_key, status, next_run_at)
     SELECT workspace_id, '${rebuildId}', queue, job_type, 'fixture-redis-rebuild',
            'pending', now() + interval '4 minutes'
       FROM facai.background_jobs WHERE id = '${item.data.jobId}'
     RETURNING floor(extract(epoch FROM next_run_at) * 1000)::bigint`,
  ).split('\n')[0];
  assert.match(dueMs, /^\d+$/);
  const recoveringApp = appId();
  compose('up', '-d', '--wait', '--wait-timeout', '30', 'redis');
  const redis = (...args) => compose('exec', '-T', 'redis', 'redis-cli', '--raw', ...args);
  let restoredScore = '';
  const until = Date.now() + 70_000;
  while (Date.now() < until) {
    const key = redis('--scan', '--pattern', 'getrich:v1:*:queue:delayed:zset');
    if (key) restoredScore = redis('ZSCORE', key, rebuildId);
    if (restoredScore) break;
    await sleep(1000);
  }
  assert.equal(restoredScore, dueMs, 'Redis must recover the exact PostgreSQL deadline');
  assert.equal(appId(), recoveringApp, 'Redis recovery should not require an app restart');
  await status(rebuildId, 'pending:0');
  assert.doesNotMatch(
    compose('logs', '--no-color', 'postgres'),
    /column "(run_at|kind)" does not exist/,
  );
  console.log('PASS', 'Redis reconnect rebuilt a PostgreSQL-only pending deadline');

  // A bad message must not block the rest of the History page. Its durable
  // repair obligation is separate from the processed cursor and freshness.
  const baseline = new Date(Date.now() - 90 * 60_000).toISOString();
  pg(`INSERT INTO facai.gmail_mailbox_sync(workspace_id,account_id,history_id,last_history_sync_at,last_full_sync_at,sync_status)
      SELECT workspace_id,id,100,'${baseline}','${baseline}','idle'
      FROM facai.mail_accounts WHERE grant_id='${grant}'
      ON CONFLICT (workspace_id,account_id) DO UPDATE SET
        history_id=100,last_history_sync_at='${baseline}',last_full_sync_at='${baseline}',sync_status='idle'`);
  await json('PUT', admin, {
    revision: setup.revision,
    clientId: app,
    pubsubEnabled: false,
    syncEnabled: true,
  });
  const sync = async () => (await json('GET', ep + '/sync-status?account=' + account)).data;
  const hasMail = id => pg(`SELECT count(*) FROM facai.mail_messages m JOIN facai.mail_accounts a ON a.id=m.account_id AND a.workspace_id=m.workspace_id WHERE a.grant_id='${grant}' AND m.external_id='${id}' AND m.deleted_at IS NULL`) === '1';
  await untilValue('bad message remains pending while healthy mail and cursor advance', 35_000, async () => {
    const data = await sync();
    return (data.unresolvedBadMessages ?? 0) >= 1 &&
      ['repair_needed','repair_pending'].includes(data.state) &&
      data.processedHistoryId === '105' &&
      Date.parse(data.lastSyncedAt) > Date.parse(baseline) &&
      hasMail('healthy-inbound') && !hasMail('repair-inbound') && data;
  });
  compose(
    'exec',
    '-T',
    'mock',
    'node',
    '-e',
    "fetch('http://127.0.0.1:9033/enable-body',{method:'POST'}).then(r=>{if(!r.ok)process.exit(1)})",
  );
  // Production's compensation interval is five minutes. Recreate only the
  // isolated application to exercise immediate startup compensation instead
  // of shortening production timing or waiting for the next periodic poll.
  const repairApp = appId();
  compose('up', '-d', '--no-deps', '--force-recreate', '--wait', '--wait-timeout', '50', 'app');
  assert.notEqual(appId(), repairApp);
  const repaired = await untilValue(
    'sync freshness should advance after body recovery',
    45_000,
    async () => {
      const data = await sync();
      return (
        data.state === 'idle' &&
        (data.unresolvedBadMessages ?? 0) === 0 &&
        data.processedHistoryId === '105' &&
        Date.parse(data.lastSyncedAt) > Date.parse(baseline) &&
        hasMail('healthy-inbound') && hasMail('repair-inbound') &&
        data
      );
    },
  );
  assert.ok(repaired.syncedCount >= 2);
  console.log(
    'PASS',
    'healthy mail and cursor advanced despite bad message; durable repair restored the missing body once',
  );
} catch (e) {
  console.error(e);
  if (started) {
    try {
      console.error(compose('ps', '-a'));
      console.error(compose('logs', '--tail', '24', 'app', 'mock', 'postgres', 'redis', 'migrate'));
    } catch {
      /* Preserve the test failure. */
    }
  }
  process.exitCode = 1;
} finally {
  let cleaned = !started;
  if (started)
    try {
      compose('down', '-v', '--remove-orphans');
      cleaned = true;
    } catch (e) {
      console.error('cleanup failed for', project, e.status);
      process.exitCode = 1;
    }
  if (cleaned && existsSync(dir)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Container bind mounts (e.g. Postgres/App data) may be owned by a container UID on Linux.
      docker(
        'run',
        '--rm',
        '--pull',
        'never',
        '--network',
        'none',
        '--entrypoint',
        'sh',
        '--mount',
        `type=bind,src=${dir},dst=/fixture`,
        mockImage,
        '-ec',
        'find /fixture -mindepth 1 -delete',
      );
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
