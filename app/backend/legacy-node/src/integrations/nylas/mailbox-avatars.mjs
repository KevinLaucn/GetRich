import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getDomain } from 'tldts';
import { avatarDataUrl, fetchPublicImage, lookupBimi } from './avatar-images.mjs';

// Official public brand image when no BIMI image is published. This is not a verification badge.
const publicBrands = new Map([
  ['google.com', 'https://www.gstatic.com/images/branding/product/1x/googleg_48dp.png'],
]);

export function createMailboxAvatars({ directory, fetchImage = fetchPublicImage, txt = lookupBimi, now = Date.now }) {
  const cache = new Map();
  const profilePath = (settings, account) => join(directory, 'mailbox-avatars',
    createHash('sha256').update(JSON.stringify([settings.applicationId, settings.region, account.id])).digest('hex') + '.json');
  function cached(key, load) {
    const saved = cache.get(key);
    if (saved?.expires > now()) return saved.pending;
    const pending = load().catch(() => null);
    if (cache.size >= 128) cache.delete(cache.keys().next().value);
    cache.set(key, { pending, expires: now() + 5 * 60_000 });
    return pending;
  }
  return {
    async saveProfile(settings, account, profile) {
      if (profile?.captureStatus && profile.captureStatus !== 'received') return profile.captureStatus;
      if (account.provider !== 'google' || profile?.email?.toLowerCase() !== account.email?.toLowerCase() ||
        profile?.sub !== account.id) return 'identity_mismatch';
      if (typeof profile.picture !== 'string') return 'missing_picture';
      const image = new URL(profile.picture);
      if (image.protocol !== 'https:' || !/^lh\d+\.googleusercontent\.com$/.test(image.hostname) || image.username || image.password) return 'unsupported_picture_url';
      const path = profilePath(settings, account);
      await mkdir(join(directory, 'mailbox-avatars'), { recursive: true, mode: 0o700 });
      const temp = path + '.' + randomBytes(8).toString('hex');
      // Persist only the photo locator, never OAuth tokens.
      await writeFile(temp, JSON.stringify({ email: account.email, picture: image.href }), { mode: 0o600 });
      await rename(temp, path);
      cache.delete(path);
      return 'saved';
    },
    profile(settings, account) {
      const path = profilePath(settings, account);
      return cached(path, async () => {
        const data = JSON.parse(await readFile(path, 'utf8'));
        if (data.email?.toLowerCase() !== account.email?.toLowerCase()) return null;
        return avatarDataUrl(await fetchImage(data.picture));
      });
    },
    brand(email) {
      const domain = email.split('@')[1]?.toLowerCase();
      const root = getDomain(domain ?? '', { allowPrivateDomains: true });
      if (!root) return Promise.resolve(null);
      return cached('brand:' + domain, async () => {
        for (const candidate of [...new Set([domain, root])]) {
          const records = (await txt('default._bimi.' + candidate)).filter((record) => /^v=BIMI1\s*;/i.test(record));
          if (records.length > 1) return null;
          if (!records.length) continue;
          const fields = records[0].split(';').map((field) => field.trim());
          const logos = fields.filter((field) => /^l=/i.test(field));
          if (logos.length !== 1 || !logos[0].slice(2).trim()) break;
          return avatarDataUrl(await fetchImage(logos[0].slice(2).trim()));
        }
        const fallback = publicBrands.get(root);
        return fallback ? avatarDataUrl(await fetchImage(fallback)) : null;
      });
    },
  };
}
