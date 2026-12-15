// Reads the password from stdin; prints only the salted verifier for private config/app.env in production.
import { randomBytes, scryptSync } from 'node:crypto';
import { readFileSync } from 'node:fs';

const email = process.argv[2]?.trim().toLowerCase();
if (!email || email.length > 254 || !/^[^@\s]+@[^@\s]+$/.test(email)) throw new Error('Provide the administrator email as the first argument.');
const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
if (!password || password.length > 128) throw new Error('Invalid password length.');
const salt = randomBytes(16).toString('hex');
const digest = scryptSync(JSON.stringify([email, password]), salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
process.stdout.write(salt + ':' + digest.toString('hex') + '\n');
