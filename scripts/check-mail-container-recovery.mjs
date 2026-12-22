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

const image = process.argv[2];
if (!image || image.startsWith('-')) {
  throw new Error('Usage: node scripts/check-mail-container-recovery.mjs LOCAL_IMAGE');
}
const project = 'getrich-pause-e2e-' + randomBytes(6).toString('hex');
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([k]) =>
      !/^(GETRICH_|FACAI_|POSTGRES_|DATABASE_|NYLAS_|ZERNIO_|COMPOSE_|DOCKER_HOST$|DOCKER_CONTEXT$|PORT$)/.test(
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
docker('image', 'inspect', 'node:22-bookworm');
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
const grant = 'fixture-grant',
  app = 'fixture-application';
const ep = '/api/integrations/nylas/mail';
const admin = '/api/account/integrations/nylas/configuration';
const json = async (method, url, payload, ok = 200) => {
  const r = await fetch(origin + url, {
    method,
    headers: {
      Origin: origin,
      'Sec-Fetch-Site': 'same-origin',
      'X-GetRich-Mail-Send-Protocol': '2',
      Referer: origin + '/app/mail',
      'Content-Type': 'application/json',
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
  return { data, cookie: r.headers.get('set-cookie')?.split(';')[0] };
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
    const value = await check();
    if (value) return value;
    await sleep(300);
  }
  assert.fail(message);
};
try {
  const base = readFileSync('docker-compose.example.yml', 'utf8')
    .replace(
      '  redis:\n',
      "  mock:\n    image: node:22-bookworm\n    command: [node, /fixture.mjs]\n    volumes:\n      - './mock.mjs:/fixture.mjs:ro'\n    networks: [database]\n  redis:\n",
    )
    .replace(
      '      GETRICH_RUNTIME: docker',
      '      GETRICH_RUNTIME: docker\n      GETRICH_ISOLATED_TEST_MODE: 1\n      GETRICH_TEST_NYLAS_API_ORIGIN: http://mock:9033',
    );
  assert.ok(
    base.includes('GETRICH_TEST_NYLAS_API_ORIGIN: http://mock:9033') &&
      base.includes('    image: node:22-bookworm'),
    'Production Compose structure changed; update the test-only mock injection',
  );
  put('docker-compose.yml', base);
  put(
    'mock.mjs',
    `
import http from 'node:http';
const counts=new Map();
let bodyAvailable=false;
const inbound={id:'repair-inbound',thread_id:'repair-thread',grant_id:'${grant}',
  date:Math.floor(Date.now()/1000),subject:'Synthetic repair only',
  from:[{email:'outside@example.test'}],to:[{email:'sender@example.test'}],folders:['INBOX'],unread:true};
http.createServer(async(req,res)=>{
  const u=new URL(req.url,'http://mock:9033');
  let body={data:[]}, code=200;
  if(u.pathname==='/count'){res.writeHead(200);res.end(String(counts.get(u.searchParams.get('subject'))||0));return;}
  if(u.pathname==='/enable-body'&&req.method==='POST'){bodyAvailable=true;res.writeHead(204);res.end();return;}
  if(u.pathname==='/v3/applications'){body={data:{application_id:'${app}',region:'us',environment:'sandbox'}};}
  else if(u.pathname==='/v3/applications/redirect-uris'){body={data:[{url:'${origin}/api/integrations/nylas/callback'}]};}
  else if(u.pathname==='/v3/grants/${grant}/messages/send'&&req.method==='POST'){
    let raw=''; for await(const c of req) raw+=c;const m=JSON.parse(raw);
    if(!Array.isArray(m.to)||m.to.length!==1||m.to[0].email!=='recipient@example.test'){code=400;body={error:{type:'invalid'}};}
    else{
      const count=(counts.get(m.subject)||0)+1;counts.set(m.subject,count);
      body={data:{id:'sent-'+m.subject,thread_id:'thread-'+m.subject,grant_id:'${grant}',object:'message'}};
    }
  }
  else if(u.pathname==='/v3/grants/${grant}') {body={data:{id:'${grant}',provider:'google',email:'sender@example.test'}};}
  else if(u.pathname==='/v3/grants/${grant}/folders') {body={data:[{id:'INBOX',name:'Inbox'}]};}
  else if(u.pathname==='/v3/grants/${grant}/messages') {body={data:[inbound]};}
  else if(u.pathname==='/v3/grants/${grant}/messages/repair-inbound'){
    if(bodyAvailable){body={data:{...inbound,body:'<p>Synthetic body now available</p>'}};}
    else{code=503;body={request_id:'fixture-body-unavailable',error:{type:'api.service_unavailable_error',message:'Try again'}};}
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
    applicationId: app,
    region: 'us',
    apiKey: 'fixture-only',
    webhookEnabled: false,
    syncEnabled: false,
  });
  pg(
    `SELECT facai.upsert_local_nylas_binding('${app}','us','${grant}','sender@example.test','google')`,
  );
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

  // A scan advanced the pagination/repair markers, but one body is still
  // pending. The user-facing successful-sync time must not advance yet.
  const baseline = new Date(Date.now() - 90 * 60_000).toISOString();
  pg(`INSERT INTO facai.mail_sync_state(workspace_id,account_id,sync_scope,checkpoint)
      SELECT workspace_id,id,'nylas-archive-v1',jsonb_build_object(
        'state','complete','lastFullAt','${baseline}','lastRepairAt','${baseline}',
        'lastSyncedAt','${baseline}','lastRunAt','${baseline}')
      FROM facai.mail_accounts WHERE grant_id='${grant}'`);
  await json('PUT', admin, {
    revision: setup.revision,
    applicationId: app,
    region: 'us',
    webhookEnabled: false,
    syncEnabled: true,
  });
  const readCheckpoint = () =>
    JSON.parse(
      pg("SELECT checkpoint FROM facai.mail_sync_state WHERE sync_scope='nylas-archive-v1'"),
    );
  await untilValue('repair should finish listing and leave one pending body', 25_000, () => {
    const cp = readCheckpoint();
    return (
      cp.state === 'retrying' &&
      Date.parse(cp.lastRepairAt) > Date.parse(baseline) &&
      cp.deferredMessages?.['repair-inbound']?.attempts === 1 &&
      !cp.lease
    );
  });
  const sync = async () => (await json('GET', ep + '/sync-status?account=' + account)).data;
  const partial = await sync();
  assert.equal(partial.state, 'retrying');
  assert.equal(Date.parse(partial.lastSyncedAt), Date.parse(baseline));
  compose(
    'exec',
    '-T',
    'mock',
    'node',
    '-e',
    "fetch('http://127.0.0.1:9033/enable-body',{method:'POST'}).then(r=>{if(!r.ok)process.exit(1)})",
  );
  const repaired = await untilValue(
    'sync freshness should advance after body recovery',
    45_000,
    async () => {
      const data = await sync();
      return (
        data.state === 'complete' && Date.parse(data.lastSyncedAt) > Date.parse(baseline) && data
      );
    },
  );
  assert.equal(repaired.syncedCount, 1);
  console.log(
    'PASS',
    'partial repair retained the old successful-sync time; body recovery advanced it once',
  );
} catch (e) {
  console.error(e);
  if (started) {
    try {
      console.error(compose('ps', '-a'));
      console.error(compose('logs', '--tail', '24', 'app', 'mock'));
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
  if (cleaned && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
}
