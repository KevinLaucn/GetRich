import assert from 'node:assert/strict';
import test from 'node:test';
import {
  requestAccountOperation,
  requestApi,
  uploadBinaryApi,
  uploadWebDavBinary,
  downloadWebDavBinary,
} from '../../app/frontend/src/services/http-client.ts';
import { setActiveDesktopServer } from '../../app/frontend/src/lib/platform/index.ts';
import {
  setActiveCacheScope,
  resetPersistentCacheScopeForTests,
} from '../../app/frontend/src/lib/query-client.ts';

const account = 'a'.repeat(64);
const uploadQuery = {
  account,
  draftLocalId: '123e4567-e89b-42d3-a456-426614174000',
  filename: 'cards.pdf',
};
const good = {
  id: '123e4567-e89b-42d3-a456-426614174001',
  filename: 'cards.pdf',
  contentType: 'application/pdf',
  byteSize: 3,
  sha256: 'b'.repeat(64),
  authGeneration: 1,
};
const bad = { ...good, byteSize: '3' };
const bytes = Uint8Array.of(1, 2, 3);

test('required body, absent required query/path and wrong typed wire params fail before network', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  for (const [id, options] of [
    ['shippingToolQuoteRates', {}],
    ['agentMessagesList', {}],
    ['mailThread', {}],
    ['tasksList', { query: { limit: '2' } }],
    ['tasksList', { query: { openOnly: 'false' } }],
    ['agentMessagesList', { path: { sessionId: 12 } }],
    ['accountSession', { query: { bogus: 'x' } }],
  ])
    await assert.rejects(requestAccountOperation(id, options), {
      status: 400,
      code: 'invalid_request',
    });
  assert.equal(fetch.mock.callCount(), 0);
});

test('error response validation preserves actual status/code and rejects invalid JSON error metadata', async (t) => {
  let payload = { error: 'login_required' };
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json(payload, { status: 401, headers: { 'Retry-After': '17' } }),
  );
  await assert.rejects(requestAccountOperation('accountSession'), {
    status: 401,
    code: 'login_required',
    retryAfter: 17,
  });
  payload = { error: 42 };
  await assert.rejects(requestAccountOperation('accountSession'), {
    status: 502,
    code: 'invalid_response',
  });
  assert.equal(fetch.mock.callCount(), 2);
});

test('204 and binary responses do not invoke JSON response validation', async (t) => {
  t.mock.method(globalThis, 'fetch', async (request) =>
    new URL(request.url).pathname.includes('heartbeat')
      ? new Response(null, { status: 204 })
      : new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } }),
  );
  assert.equal(
    await requestAccountOperation('postWebsiteHeartbeat', { body: { presence: 'online' } }),
    undefined,
  );
  const { response } = await requestApi('mailRawMessage', {
    query: { account, thread: 'b'.repeat(64), message: 'c'.repeat(64) },
  });
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
});

test('Web fetch upload rejects malformed metadata and invalid params, preserves bytes and valid metadata', async (t) => {
  let payload = bad;
  const fetch = t.mock.method(globalThis, 'fetch', async (target, init) => {
    assert.equal(new URL(target).searchParams.get('filename'), 'cards.pdf');
    assert.deepEqual(new Uint8Array(await new Response(init.body).arrayBuffer()), bytes);
    return Response.json(payload);
  });
  await assert.rejects(
    uploadBinaryApi('mailDraftAttachmentUpload', { ...uploadQuery, draftLocalId: 'bad' }, bytes),
    { status: 400, code: 'invalid_request' },
  );
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(uploadBinaryApi('mailDraftAttachmentUpload', uploadQuery, bytes), {
    status: 502,
    code: 'invalid_response',
  });
  payload = good;
  assert.deepEqual(await uploadBinaryApi('mailDraftAttachmentUpload', uploadQuery, bytes), good);
});

test('XHR upload uses the same generated metadata boundary without altering progress or bytes', async (t) => {
  const prev = globalThis.XMLHttpRequest;
  let payload = bad,
    sent = 0,
    progress = 0;
  class FakeXhr {
    upload = {};
    status = 200;
    open(method, url) {
      assert.equal(method, 'POST');
      assert.equal(new URL(url).searchParams.get('filename'), 'cards.pdf');
    }
    setRequestHeader() {}
    getResponseHeader() {
      return 'application/json';
    }
    send(file) {
      sent++;
      assert.equal(file.size, 3);
      this.upload.onprogress?.({ lengthComputable: true, loaded: 3, total: 3 });
      this.responseText = JSON.stringify(payload);
      queueMicrotask(() => this.onload());
    }
    abort() {}
  }
  globalThis.XMLHttpRequest = FakeXhr;
  t.after(() => {
    globalThis.XMLHttpRequest = prev;
  });
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const opts = {
    onProgress: (current, total) => {
      assert.equal(current, total);
      progress++;
    },
  };
  await assert.rejects(uploadBinaryApi('mailDraftAttachmentUpload', uploadQuery, blob, opts), {
    status: 502,
    code: 'invalid_response',
  });
  payload = good;
  assert.deepEqual(
    await uploadBinaryApi('mailDraftAttachmentUpload', uploadQuery, blob, opts),
    good,
  );
  assert.equal(sent, 2);
  assert.equal(progress, 2);
});

test('desktop native binary upload metadata is validated at the same boundary', async (t) => {
  const oldStorage = globalThis.localStorage,
    oldTauri = globalThis.__TAURI_INTERNALS__;
  const map = new Map();
  globalThis.localStorage = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
    removeItem: (key) => map.delete(key),
  };
  resetPersistentCacheScopeForTests();
  setActiveCacheScope({
    serverOrigin: 'https://example.test',
    accountEmail: 'alice@example.test',
    dataSource: 'live',
  });
  setActiveDesktopServer('https://example.test');
  let payload = bad,
    uploaded = 0;
  globalThis.__TAURI_INTERNALS__ = {
    invoke: async (command, args, options) => {
      if (command === 'desktop_begin_mail_attachment_upload') return 'upload-fixture';
      if (command === 'desktop_cancel_mail_attachment_upload') return;
      assert.equal(command, 'desktop_http_upload_binary');
      assert.deepEqual(args, bytes);
      assert.equal(options.headers['x-getrich-upload-id'], 'upload-fixture');
      uploaded++;
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      };
    },
  };
  t.after(() => {
    globalThis.localStorage = oldStorage;
    globalThis.__TAURI_INTERNALS__ = oldTauri;
    resetPersistentCacheScopeForTests();
  });
  await assert.rejects(uploadBinaryApi('mailDraftAttachmentUpload', uploadQuery, bytes), {
    status: 502,
    code: 'invalid_response',
  });
  payload = good;
  assert.deepEqual(await uploadBinaryApi('mailDraftAttachmentUpload', uploadQuery, bytes), good);
  assert.equal(uploaded, 2);
});

test('WebDAV raw transfers use the generated query and exact status response contracts', async (t) => {
  const item = {
    name: 'test.bin',
    path: '/test.bin',
    kind: 'file',
    sizeBytes: 3,
    modifiedAt: null,
    mimeType: 'application/octet-stream',
    etag: null,
  };
  let uploadStatus = 201;
  let payload = { ...item, sizeBytes: '3' };
  let media = 'application/octet-stream';
  const fetch = t.mock.method(globalThis, 'fetch', async (target, init) => {
    const url = new URL(target.url ?? target);
    if (url.pathname.endsWith('/upload')) {
      assert.equal(url.searchParams.get('filename'), 'test.bin');
      assert.equal(url.searchParams.get('overwrite'), 'false');
      assert.deepEqual(new Uint8Array(await new Response(init.body).arrayBuffer()), bytes);
      return Response.json(payload, { status: uploadStatus });
    }
    assert.equal(url.pathname, '/api/account/webdav/files/download');
    assert.equal(url.searchParams.get('path'), '/test.bin');
    return new Response(bytes, { headers: { 'Content-Type': media } });
  });
  await assert.rejects(uploadBinaryApi('webdavUpload', { directory: '/' }, bytes), { status: 400 });
  assert.equal(fetch.mock.callCount(), 0);
  const query = { directory: '/', filename: 'test.bin', overwrite: false };
  await assert.rejects(uploadWebDavBinary(query, bytes), { status: 502 });
  payload = item;
  uploadStatus = 200;
  await assert.rejects(uploadWebDavBinary(query, bytes), { status: 502 });
  uploadStatus = 201;
  assert.deepEqual(await uploadWebDavBinary(query, bytes), item);
  assert.deepEqual(
    new Uint8Array(await (await downloadWebDavBinary('/test.bin')).arrayBuffer()),
    bytes,
  );
  media = 'text/html';
  await assert.rejects(downloadWebDavBinary('/test.bin'), { status: 502 });
});
