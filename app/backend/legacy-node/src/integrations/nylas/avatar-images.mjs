import { lookup, resolveTxt } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Resvg } from '@resvg/resvg-js';

const blocked = new BlockList();
for (const [ip, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10],
  ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3]]) blocked.addSubnet(ip, prefix, 'ipv4');
blocked.addSubnet('2001::', 23, 'ipv6');
blocked.addSubnet('2002::', 16, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
export function publicImageAddress(address) {
  const family = isIP(address);
  return family === 4 ? !blocked.check(address, 'ipv4')
    : family === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

async function publicLookup(host, options) {
  let answers = [];
  try { answers = await lookup(host, options); } catch { /* Try the fixed public resolver below. */ }
  if (answers.length && answers.every(({ address }) => publicImageAddress(address))) return answers;
  // Local DNS proxies can return synthetic private addresses. Resolve publicly and still pin
  // only public addresses; never relax the private-network restriction for a local proxy.
  const response = await fetch('https://dns.google/resolve?' + new URLSearchParams({ name: host, type: 'A' }), {
    signal: AbortSignal.timeout(4000), redirect: 'error',
  });
  if (!response.ok) throw new Error('Avatar DNS unavailable');
  const data = await response.json();
  return (data.Answer ?? []).filter((row) => row.type === 1).map((row) => ({ address: row.data, family: 4 }));
}

export async function fetchPublicImage(input, { resolve = publicLookup, redirects = 0 } = {}) {
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') ||
    isIP(url.hostname.replace(/^\[|\]$/g, ''))) throw new Error('Invalid avatar URL');
  const answers = await Promise.race([
    resolve(url.hostname, { all: true, verbatim: true }),
    new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('Avatar DNS timeout')), 4000); timer.unref(); }),
  ]);
  if (!answers.length || answers.some(({ address }) => !publicImageAddress(address)))
    throw new Error('Avatar host is not public');
  // Pin the checked address at connection time; never forward credentials or cookies.
  const target = answers[0];
  return new Promise((resolveResult, reject) => {
    const req = request(url, {
      signal: AbortSignal.timeout(6000),
      lookup: (_hostname, options, done) => options.all
        ? done(null, [target]) : done(null, target.address, target.family),
      headers: { Accept: 'image/*' },
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
        res.resume();
        if (redirects >= 2 || !res.headers.location) return reject(new Error('Avatar redirect limit'));
        fetchPublicImage(new URL(res.headers.location, url), { resolve, redirects: redirects + 1 })
          .then(resolveResult, reject);
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error('Avatar unavailable')); return; }
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > 256 * 1024) req.destroy(new Error('Avatar too large'));
        else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => resolveResult(Buffer.concat(chunks)));
    });
    req.on('error', reject);
    req.end();
  });
}

export function avatarDataUrl(bytes) {
  if (bytes.length > 256 * 1024) throw new Error('Avatar too large');
  let mime;
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') mime = 'image/png';
  else if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') mime = 'image/jpeg';
  else if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString())) mime = 'image/gif';
  else if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') mime = 'image/webp';
  else {
    const svg = bytes.toString('utf8');
    // BIMI is a self-contained vector. Reject external resources, entities and active content.
    if (!/<svg[\s>]/i.test(svg) || /<!DOCTYPE|<!ENTITY|<\??(?:script|image|foreignObject|style|filter|fe\w+)\b|\bon\w+\s*=|\b(?:href|src)\s*=|url\s*\(/i.test(svg))
      throw new Error('Unsupported avatar image');
    const image = new Resvg(svg, { font: { loadSystemFonts: false }, fitTo: { mode: 'width', value: 96 } });
    if (!Number.isFinite(image.width) || !Number.isFinite(image.height) || image.width <= 0 ||
      image.height / image.width < 0.5 || image.height / image.width > 2) throw new Error('Invalid avatar dimensions');
    bytes = image.render().asPng();
    mime = 'image/png';
  }
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

export async function lookupBimi(name) {
  try {
    const records = (await resolveTxt(name)).map((parts) => parts.join(''));
    if (records.length) return records;
  } catch { /* Local DNS proxies may report no-data for valid BIMI records. */ }
  {
    // Confirm negative answers through a fixed public DNS endpoint as well.
    const response = await fetch('https://dns.google/resolve?' + new URLSearchParams({ name, type: 'TXT' }), {
      signal: AbortSignal.timeout(4000), redirect: 'error',
    });
    if (!response.ok) throw new Error('BIMI DNS unavailable');
    const data = await response.json();
    if (data.Status !== 0 && data.Status !== 3) throw new Error('BIMI DNS unavailable');
    return (data.Answer ?? []).filter((row) => row.type === 16).map((row) =>
      row.data.startsWith('"') ? [...row.data.matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"/g)]
        .map((match) => JSON.parse('"' + match[1] + '"')).join('') : row.data);
  }
}
