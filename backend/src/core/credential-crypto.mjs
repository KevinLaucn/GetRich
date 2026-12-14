import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const MAX_SECRET_BYTES = 65536;
const validContext = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;

function contextData(context) {
  const parts = [context?.purpose, context?.workspaceId, context?.recordId];
  if (parts.some((value) => typeof value !== 'string' || !validContext.test(value)))
    throw new Error('Invalid credential encryption context.');
  return Buffer.from(JSON.stringify(['facai-credentials', VERSION, ...parts]));
}

function decode(value, length) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value))
    throw new Error('Invalid encoded field.');
  const bytes = Buffer.from(value, 'base64url');
  if ((length !== undefined && bytes.length !== length) || bytes.toString('base64url') !== value)
    throw new Error('Invalid encoded field.');
  return bytes;
}

export async function loadCredentialCrypto(env = process.env, read = readFile) {
  const direct = env.FACAI_MASTER_KEY;
  const path = env.FACAI_MASTER_KEY_FILE;
  if (Boolean(direct) === Boolean(path))
    throw new Error('Configure exactly one server-side master key source.');
  let key;
  try {
    const encoded = (direct || (await read(path, 'utf8'))).trim();
    if (encoded.length !== 43) throw new Error('Unexpected key length.');
    key = decode(encoded, 32);
  } catch {
    throw new Error('Invalid application master key: expected 32 bytes encoded as base64url.');
  }
  const keyId = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return Object.freeze({
    stableId(purpose, ...parts) {
      return createHmac('sha256', key).update(JSON.stringify(['facai-stable-id', purpose, ...parts])).digest('hex');
    },
    encrypt(plaintext, context) {
      if (
        typeof plaintext !== 'string' ||
        !plaintext ||
        Buffer.byteLength(plaintext) > MAX_SECRET_BYTES
      )
        throw new Error('Invalid credential plaintext size.');
      const aad = contextData(context);
      const nonce = randomBytes(12);
      const cipher = createCipheriv(ALGORITHM, key, nonce, { authTagLength: 16 });
      cipher.setAAD(aad);
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      return [
        VERSION,
        keyId,
        nonce.toString('base64url'),
        cipher.getAuthTag().toString('base64url'),
        ciphertext.toString('base64url'),
      ].join('.');
    },
    decrypt(envelope, context) {
      const aad = contextData(context);
      if (typeof envelope !== 'string' || envelope.length > 88000)
        throw new Error('Invalid encrypted credential.');
      try {
        const parts = envelope.split('.');
        if (parts.length !== 5 || parts[0] !== VERSION || parts[1] !== keyId)
          throw new Error('Unknown key or format.');
        const nonce = decode(parts[2], 12);
        const tag = decode(parts[3], 16);
        const ciphertext = decode(parts[4]);
        if (ciphertext.length > MAX_SECRET_BYTES)
          throw new Error('Invalid encrypted credential size.');
        const decipher = createDecipheriv(ALGORITHM, key, nonce, { authTagLength: 16 });
        decipher.setAAD(aad);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      } catch {
        throw new Error('Credential decryption failed.');
      }
    },
  });
}
