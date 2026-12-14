import { createECDH, createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import * as webPush from 'web-push';
import { createMailForeground } from './mail-foreground.mjs';
import { mailNotificationContent } from '../../../../frontend/src/config/mail-notification-content.js';
import { mailThreadPath } from '../../../../frontend/src/config/page-paths.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const interval = 30_000;
const digest = (value) => createHash('sha256').update(value).digest('hex');
const context = (id) => ({ purpose: 'mail-web-push', workspaceId: 'local-preview', recordId: id });
const base64key = (value, size) => typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value) &&
  Buffer.from(value, 'base64url').length === size && Buffer.from(value, 'base64url').toString('base64url') === value;

export function validateSubscription(value) {
  try {
    const target = new URL(value.endpoint);
    const host = target.hostname;
    const approved = (
      ((host === 'fcm.googleapis.com' || host === 'updates.push.services.mozilla.com') && target.pathname.startsWith('/')) ||
      (host === 'web.push.apple.com' || host.endsWith('.push.apple.com')) ||
      host.endsWith('.notify.windows.com')
    );
    if (!approved || target.protocol !== 'https:' || target.port || target.username || target.password || target.hash ||
        value.endpoint.length > 2048 || !base64key(value.keys?.p256dh, 65) || !base64key(value.keys?.auth, 16) ||
        !value.keys.p256dh.startsWith('B')) return null;
    // Reject invalid public curve points before persisting.
    const curve = createECDH('prime256v1');
    curve.generateKeys();
    curve.computeSecret(Buffer.from(value.keys.p256dh, 'base64url'));
    return { endpoint: target.href, keys: { auth: value.keys.auth, p256dh: value.keys.p256dh } };
  } catch { return null; }
}

export function validPushTimeZone(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_+/-]{1,80}$/.test(value)) return null;
  try {
    return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
  } catch { return null; }
}

export function pushQuietHours({ quiet, quiet_start: start, quiet_end: end, time_zone: zone }, now) {
  if (!quiet || start === end) return false;
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(now);
  return start < end ? time >= start && time < end : time >= start || time < end;
}

export async function loadWebPushVapid(path) {
  const keys = JSON.parse(await readFile(path, 'utf8'));
  if (!/^mailto:[^\s@]+@[^\s@]+$/.test(keys.subject ?? '') ||
      !base64key(keys.publicKey, 65) || !base64key(keys.privateKey, 32)) {
    throw new Error('Invalid Web Push keys.');
  }
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(Buffer.from(keys.privateKey, 'base64url'));
  if (ecdh.getPublicKey().toString('base64url') !== keys.publicKey) throw new Error('Invalid Web Push keys.');
  return { subject: keys.subject, publicKey: keys.publicKey, privateKey: keys.privateKey };
}

export function createMailWebPush({ pool, crypto, vapid, send = webPush.sendNotification, now = Date.now, log = console.error, foreground = createMailForeground() }) {
  async function deliver(subscription, payload) {
    // Re-validate at the network boundary; never follow redirects or accept arbitrary origins.
    const approved = validateSubscription(subscription);
    if (!approved) return 'gone';
    try {
      await send(approved, JSON.stringify(payload), { vapidDetails: vapid, TTL: 300, timeout: 5000,
        ...(payload.topic ? { topic: payload.topic } : {}) });
      return 'sent';
    } catch (error) {
      if ([404, 410].includes(error?.statusCode)) return 'gone';
      return !error?.statusCode || error.statusCode === 429 || error.statusCode >= 500 ? 'retry' : 'failed';
    }
  }
  const load = ({ id, encrypted_subscription }) => JSON.parse(crypto.decrypt(encrypted_subscription, context(id)));
  let timer;
  let previewSource;
  let busy = false;
  let lastWarning = -Infinity;
  let lastPrune = -Infinity;
  return {
    publicKey: vapid.publicKey,
    foreground,
    async subscribe(subject, device, raw, zone) {
      const subscription = validateSubscription(raw);
      const timezone = validPushTimeZone(zone);
      if (!subscription || !timezone) return null;
      const id = uuid.test(device ?? '') ? device : randomUUID();
      const sealed = crypto.encrypt(JSON.stringify(subscription), context(id));
      const { rows } = await pool.query('SELECT facai.put_local_mail_push($1,$2,$3,$4,$5) AS saved',
        [subject, id, digest(subscription.endpoint), sealed, timezone]);
      return rows[0]?.saved ? id : false;
    },
    async unsubscribe(subject, id) {
      if (!uuid.test(id ?? '')) return;
      await pool.query('SELECT facai.remove_local_mail_push($1,$2)', [subject, id]);
      foreground.close(id);
    },
    async status(subject, id) {
      if (!uuid.test(id ?? '')) return null;
      const { rows } = await pool.query('SELECT * FROM facai.read_my_local_mail_push($1,$2)', [subject, id]);
      return rows[0] ? digest(load(rows[0]).endpoint) : null;
    },
    async test(subject, id, prefs, testId) {
      if (!uuid.test(id ?? '')) return 'gone';
      const { rows } = await pool.query('SELECT * FROM facai.read_my_local_mail_push($1,$2)', [subject, id]);
      if (!rows[0]) return 'gone';
      const zone = rows[0].time_zone;
      if (prefs?.browserNotificationsEnabled !== true) return 'disabled';
      if (pushQuietHours({ quiet: prefs.quietHoursEnabled, quiet_start: prefs.quietHoursStart,
        quiet_end: prefs.quietHoursEnd, time_zone: zone }, new Date(now()))) return 'quiet';
      const latest = await previewSource?.latest(prefs.mailNotificationScope);
      if (!latest) return 'empty';
      const { title, body } = mailNotificationContent(prefs,latest);
      const result = await deliver(load(rows[0]), {
        title, body, path:mailThreadPath(latest.threadId), tag:'mail-push-test', testId,
      });
      if (result === 'gone') await this.unsubscribe(subject,id);
      return result;
    },
    async run({ list, inbox }) {
      if (busy) return;
      busy = true;
      const warn = () => { if (now() - lastWarning > 60_000) {
        lastWarning = now();
        log('Mail Web Push scan is temporarily unavailable.');
      } };
      try {
        const { rows } = await pool.query('SELECT * FROM facai.local_mail_push_scopes()');
        const scopes = new Set(rows.map(({ scope }) => scope));
        if (now() - lastPrune > 3600_000) {
          await pool.query('SELECT facai.prune_local_mail_push()');
          lastPrune = now();
        }
        if (!scopes.size) return;
        const { settings, accounts } = await list();
        for (const account of accounts) {
          if (!scopes.has('all') && !scopes.has(account.localId)) continue;
          try {
            const folder = await inbox(settings, account);
            const lease = randomUUID();
            const found = await pool.query('SELECT * FROM facai.claim_local_mail_push_v2($1,$2,$3,$4,$5,$6)',
              [settings.applicationId, settings.region, account.id, account.localId, folder, lease]);
            // Bounded concurrency keeps per-claim delivery below the lease lifetime.
            for (let i = 0; i < found.rows.length; i += 4) {
              await Promise.all(found.rows.slice(i, i+4).map(async (row) => {
                let result = 'failed';
                try {
                  if (!pushQuietHours(row, new Date(now()))) {
                    const topic = digest(row.message_id).slice(0,32);
                    const { title, body, subtitle, description } = mailNotificationContent(
                      { mailNotificationPreview: row.preview === true }, row,
                    );
                    const path = mailThreadPath(row.thread_id);
                    const handled = await foreground.offer(row.device, {
                      id: topic, account: account.localId, title, subtitle, description, path,
                    });
                    result = handled ? 'sent' : await deliver(load({ ...row, id: row.device }), {
                      title, body, path, notificationId: topic, tag: 'mail:' + topic, topic,
                    });
                  }
                } catch { /* Only a typed outcome is persisted. */ }
                await pool.query('SELECT facai.finish_local_mail_push($1,$2,$3,$4,$5)',
                  [row.device, row.ws, row.message_id, lease, result]);
              }));
            }
          } catch { warn(); }
        }
      } catch { warn(); }
      finally { busy = false; }
    },
    start(source) {
      if (timer) return;
      previewSource = source;
      timer = setInterval(() => void this.run(source), interval);
      timer.unref();
      void this.run(source);
    },
  };
}
