import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { createMailOpenPixel } from '../backend/src/modules/integrations/mail-open-pixel.mjs';

// Dedicated listener behind HTTPS; it cannot read mailboxes or send mail.
const password = (await readFile(process.env.FACAI_PIXEL_DB_PASSWORD_FILE, 'utf8')).trim();
if (!/^[a-f0-9]{64}$/.test(password)) throw new Error('Invalid pixel database secret.');
const port = Number(process.env.PORT || 4181);
if (!Number.isInteger(port) || port <= 1023 || port >= 65536)
  throw new Error('Invalid pixel port.');
const pool = new pg.Pool({
  host: process.env.FACAI_MAIL_DB_HOST || 'postgres',
  database: 'facai',
  user: 'getrich_mail_pixel',
  password,
  max: 3,
  connectionTimeoutMillis: 1500,
  statement_timeout: 1500,
});
pool.on('error', () => console.error('Pixel database connection interrupted.'));
const handler = createMailOpenPixel((digest) =>
  pool.query('SELECT facai.record_mail_pixel($1)', [digest]),
);
createServer((req, res) => void handler(req, res)).listen(port, '0.0.0.0');
