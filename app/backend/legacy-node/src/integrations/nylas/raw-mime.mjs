// Only verify transport shape here. Never parse/rebuild MIME parts or inject header fields.
export const maxRawMimeBytes = 32 * 1024 * 1024;
export const maxRawMimeEnvelopeBytes = Math.ceil(maxRawMimeBytes / 3) * 4 + 32768;

export function decodeRawMime(encoded) {
  if (encoded.length > Math.ceil(maxRawMimeBytes / 3) * 4) return { error: 'mail_size_limit' };
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(encoded)) return { error: 'invalid_response' };
  const unpadded = encoded.replace(/=+$/, '');
  const padding = encoded.length - unpadded.length;
  if (unpadded.length % 4 === 1 || (padding && encoded.length % 4 !== 0))
    return { error: 'invalid_response' };
  const bytes = Buffer.from(unpadded, 'base64url');
  if (!bytes.length || bytes.toString('base64url') !== unpadded)
    return { error: 'invalid_response' };
  if (bytes.length > maxRawMimeBytes) return { error: 'mail_size_limit' };
  // Nylas can return a MIME entity without the original envelope headers.
  const prefix = bytes.subarray(0, 262144).toString('latin1');
  const boundary = /\r?\n\r?\n/.exec(prefix);
  if (!boundary) return { error: 'invalid_response' };
  const headers = prefix.slice(0, boundary.index);
  const has = (name) => new RegExp('^' + name + ':[ \\t]*[^\\s]', 'im').test(headers);
  if (!has('MIME-Version') && !has('Content-Type') && !has('From') && !has('Message-ID'))
    return { error: 'invalid_response' };
  const kind = has('From') && has('Date') ? 'message' : 'mime';
  return { bytes, kind };
}
