import { readFile } from 'node:fs/promises';
import pg from 'pg';

export async function openWorkspacePostgres(env = process.env) {
  const password = (await readFile(env.FACAI_MAIL_DB_PASSWORD_FILE, 'utf8')).trim();
  if (!/^[a-f0-9]{64}$/.test(password)) throw new Error('Invalid workspace database secret.');
  const pool = new pg.Pool({
    host: env.FACAI_MAIL_DB_HOST || 'postgres',
    port: 5432,
    database: 'facai',
    user: 'getrich_mail_app',
    password,
    max: 3,
    connectionTimeoutMillis: 4000,
    statement_timeout: 4000,
  });
  pool.on('error', () => console.error('Workspace database connection interrupted.'));
  return pool;
}
