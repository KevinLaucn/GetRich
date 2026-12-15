import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

export const nylasWebhookPath = '/webhooks/nylas';
export const nylasWebhookMaxBytes = 1024 * 1024;
const eventKind =
  /^(message\.(?:created|updated|deleted))(?:\.(?:truncated|transformed|metadata))*$/;
const identifier = (value) =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 1024 &&
  !/[\x00-\x1f\x7f]/.test(value);
const utf8 = new TextDecoder('utf-8', { fatal: true });

function reply(response, status, value = '') {
  response.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(value),
    ...(status === 413 ? { Connection: 'close' } : {}),
    ...(status === 503 ? { 'Retry-After': '15' } : {}),
  });
  response.end(value);
}

function readRaw(request) {
  const limit = nylasWebhookMaxBytes;
  if (Number(request.headers['content-length']) > limit)
    return Promise.reject(Object.assign(new Error(), { tooLarge: true }));
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const cleanup = () => {
      request.off('data', chunk);
      request.off('end', end);
    };
    const chunk = (data) => {
      size += data.length;
      if (size > limit) {
        cleanup();
        request.pause();
        reject(Object.assign(new Error(), { tooLarge: true }));
      } else chunks.push(data);
    };
    const end = () => {
      cleanup();
      resolve(Buffer.concat(chunks, size));
    };
    request.once('aborted', () => reject(new Error()));
    request.once('error', reject);
    request.on('data', chunk);
    request.once('end', end);
  });
}

export function parseNylasWebhookEvent(value, applicationId) {
  if (value?.specversion !== '1.0' || value?.data?.application_id !== applicationId) return null;
  const kind =
    typeof value.type === 'string' && value.type.length <= 80
      ? value.type.match(eventKind)?.[1]
      : undefined;
  const object = value.data.object;
  const grant = object?.grant_id ?? value.data.grant_id;
  if (
    !kind ||
    !identifier(grant) ||
    !identifier(object?.id) ||
    !identifier(value.id) ||
    (object.grant_id && value.data.grant_id && object.grant_id !== value.data.grant_id)
  )
    return null;
  return {
    grant,
    message: object.id,
    kind,
    digest: createHash('sha256').update(value.id).digest('hex'),
  };
}

export function createNylasWebhookHandler({ secret, applicationId, enqueue }) {
  return async (request, response) => {
    let url;
    try {
      url = new URL(request.url, 'http://nylas-webhook');
    } catch {
      return reply(response, 400);
    }
    if (url.pathname !== nylasWebhookPath) return reply(response, 404);
    if (request.method === 'GET') {
      const challenge = url.searchParams.get('challenge');
      return challenge && /^[A-Za-z0-9_-]{1,256}$/.test(challenge) && url.searchParams.size === 1
        ? reply(response, 200, challenge)
        : reply(response, 400);
    }
    if (request.method !== 'POST') return reply(response, 405);
    if (url.search) return reply(response, 400);
    if (!secret) return reply(response, 503); // Challenge works before secret provisioning.
    const signature = request.headers['x-nylas-signature'];
    if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature))
      return reply(response, 401);
    let raw;
    try {
      raw = await readRaw(request);
    } catch (error) {
      return reply(response, error.tooLarge ? 413 : 400);
    }
    if (
      !timingSafeEqual(
        createHmac('sha256', secret).update(raw).digest(),
        Buffer.from(signature, 'hex'),
      )
    )
      return reply(response, 401);
    let event;
    try {
      const encoding = request.headers['content-encoding']?.trim().toLowerCase();
      if (encoding && encoding !== 'identity' && encoding !== 'gzip') return reply(response, 415);
      const bytes =
        encoding === 'gzip' ? gunzipSync(raw, { maxOutputLength: nylasWebhookMaxBytes }) : raw;
      event = parseNylasWebhookEvent(JSON.parse(utf8.decode(bytes)), applicationId);
    } catch {
      return reply(response, 400);
    }
    if (!event) return reply(response, 204);
    try {
      await enqueue(event);
    } catch {
      return reply(response, 503);
    }
    return reply(response, 204);
  };
}
