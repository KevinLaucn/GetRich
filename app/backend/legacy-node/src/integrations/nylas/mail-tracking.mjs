import { createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { NylasError } from './client.mjs';

export const digestPixel = (token) => createHash('sha256').update(token).digest('hex');

export async function loadLocalTracking(pool, env = process.env) {
  if (!env.FACAI_MAIL_PIXEL_ORIGIN) return null;
  const origin = new URL(env.FACAI_MAIL_PIXEL_ORIGIN);
  if (
    origin.protocol !== 'https:' ||
    origin.href !== origin.origin + '/' ||
    !origin.hostname.includes('.') ||
    origin.hostname.endsWith('.local') ||
    /^[\d.]+$/.test(origin.hostname)
  )
    throw new Error('Expected a dedicated HTTPS mail pixel origin.');
  const secret = env.FACAI_MASTER_KEY_FILE
    ? await readFile(env.FACAI_MASTER_KEY_FILE)
    : Buffer.from(env.FACAI_MASTER_KEY ?? '');
  if (secret.length < 32) throw new Error('Missing tracking signing material.');
  const scope = (settings, account) => [settings.applicationId, settings.region, account.id];
  return {
    async prepare(settings, account, requestKey) {
      const args = scope(settings, account);
      const token = createHmac('sha256', secret)
        .update(JSON.stringify(['getrich-mail-open-v1', ...args, requestKey]))
        .digest('base64url');
      const digest = digestPixel(token);
      const { rows } = await pool.query(
        'SELECT facai.prepare_local_mail_receipt($1,$2,$3,$4) AS ready',
        [...args, digest],
      );
      if (rows[0]?.ready !== true) throw new NylasError('mail_tracking_unavailable');
      return {
        pixelUrl: origin.origin + '/mail-open/' + token + '.png',
        confirm: ({ id, thread_id }) =>
          pool.query('SELECT facai.confirm_local_mail_receipt($1,$2,$3,$4,$5,$6)', [
            ...args,
            digest,
            id,
            typeof thread_id === 'string' && thread_id ? thread_id : null,
          ]),
      };
    },
    async list(settings, account, refs, byThread) {
      if (!refs.length) return new Map();
      const { rows } = await pool.query(
        'SELECT ref, opened FROM facai.list_local_mail_receipts($1,$2,$3,$4,$5)',
        [...scope(settings, account), refs, byThread],
      );
      return new Map(rows.map(({ ref, opened }) => [ref, opened ? 'opened' : 'pending']));
    },
  };
}
