import { readFile } from 'node:fs/promises';
import pg from 'pg';

const dbRoles = {
  ingress: ['getrich_mail_webhook', 'FACAI_WEBHOOK_DB_PASSWORD_FILE'],
  worker: ['getrich_mail_sync', 'FACAI_SYNC_DB_PASSWORD_FILE'],
};

export async function openNylasWebhookDb(mode, env = process.env) {
  const [user, file] = dbRoles[mode];
  const password = (await readFile(env[file], 'utf8')).trim();
  if (!/^[a-f0-9]{64}$/.test(password)) throw new Error('Invalid webhook database secret.');
  const pool = new pg.Pool({
    host: env.FACAI_MAIL_DB_HOST || 'postgres',
    database: 'facai',
    user,
    password,
    max: 3,
    connectionTimeoutMillis: 2000,
    statement_timeout: 3000,
  });
  pool.on('error', () => console.error('Webhook database connection interrupted.'));
  return pool;
}

export function createNylasWebhookQueue(pool, { applicationId, region }) {
  return {
    async enqueue({ grant, digest, message, kind }) {
      await pool.query('SELECT facai.enqueue_nylas_webhook($1,$2,$3,$4,$5,$6)', [
        applicationId,
        region,
        grant,
        digest,
        message,
        kind,
      ]);
    },
    async claim(token) {
      const { rows } = await pool.query('SELECT * FROM facai.claim_nylas_webhook($1,$2,$3)', [
        applicationId,
        region,
        token,
      ]);
      return rows[0] ?? null;
    },
    async finish(id, token, retryAt = null, error = null) {
      await pool.query('SELECT facai.finish_nylas_webhook($1,$2,$3,$4)', [
        id,
        token,
        retryAt,
        error,
      ]);
    },
    async prune() {
      await pool.query('SELECT facai.prune_nylas_webhook_jobs($1,$2)', [applicationId, region]);
    },
  };
}
