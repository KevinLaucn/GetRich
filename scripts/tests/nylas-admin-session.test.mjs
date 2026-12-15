import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { createNylasLocalHandler } from '../../app/backend/legacy-node/src/modules/integrations/nylas-local.mjs';

test('administrator-gated email reads and OAuth callback are tied to the initiating live session', async () => {
  let handle, active = true, exchangeCalls = 0, binds = 0;
  const server = createServer((req, res) => void handle(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const origin = 'http://localhost:' + port;
  const peerOrigin = 'http://127.0.0.1:' + port;
  const base = '/api/integrations/nylas';
  handle = createNylasLocalHandler({ origin, managed: true,
    sessionGuard: { origins: [origin, peerOrigin],
      current: (req) => active && req.headers.cookie === 'fixture=valid' ? 'session' : undefined,
      isActive: (id) => active && id === 'session',
    },
    store: { read: async () => ({ name:'fixture', applicationId:'example', region:'us', environment:'sandbox',
      callback:'registered', accounts: [], revision:'rev' }),
      bindAccount: async () => { binds++; },
    },
    client: {
      callbackRegistered: async (_, callback) => callback === origin + base + '/callback',
      authorizationUrl: (_, __, state) => 'https://example.test/?state=' + state,
      exchange: async () => { exchangeCalls++; return 'fixture-grant'; },
      grant: async () => ({ email:'test@example.test', provider:'google' }),
    },
  });
  const req = (path, { data, cookie, site = origin } = {}) => new Promise((resolve, reject) => {
    const body = data && JSON.stringify(data);
    const r = request({ host:'127.0.0.1', port, path:base+path, method:body?'POST':'GET',
      headers:{ Host:'localhost:'+port, Origin:site, ...(cookie?{ Cookie:cookie }:{}),
        ...(body?{ 'Content-Type':'application/json','Content-Length':Buffer.byteLength(body) }:{}) } },
    (res) => {
      let text = '';
      res.on('data', c => { text += c; });
      res.on('end', () => resolve({ status:res.statusCode, headers:res.headers, body:text&&JSON.parse(text) }));
    });
    r.on('error', reject); r.end(body);
  });
  const start = () => req('/authorize', { data:{ provider:'google' },cookie:'fixture=valid' });
  try {
    assert.equal((await req('/status')).status,401);
    assert.equal((await req('/mail/accounts')).status,401);
    assert.equal((await req('/status',{cookie:'fixture=valid'})).status,200);
    assert.equal((await req('/authorize',{data:{provider:'google'}, cookie:'fixture=valid',site:'https://wrong.example.test'})).status,403);
    let oauth = await start();
    assert.equal(oauth.status,200);
    active = false;
    const back = (r) => req('/callback?code=fixture&state='+new URL(r.body.url).searchParams.get('state'),
      {cookie:r.headers['set-cookie'][0].split(';')[0]});
    assert.match((await back(oauth)).headers.location,/nylas=expired/);
    assert.equal(exchangeCalls,0);
    active = true;
    oauth = await start();
    assert.match((await back(oauth)).headers.location,/nylas=connected/);
    assert.equal(exchangeCalls,1);
    assert.equal(binds,1);
    assert.match((await back(oauth)).headers.location,/nylas=expired/);
    assert.equal(binds,1);
  } finally { await new Promise(resolve=>server.close(resolve)); }
});
