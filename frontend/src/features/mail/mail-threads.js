import { scheduledFolder } from './mail-schedule.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

function threadKey(message) {
  return message.accountId && message.threadId
    ? JSON.stringify([message.accountId, message.threadId])
    : null;
}

export function demoThreadRouteId(message) {
  const own = !threadKey(message) || ['草稿', scheduledFolder].includes(message.folder);
  const key = own ? ['message', message.accountId, message.id] : ['thread', threadKey(message)];
  const bytes = sha256(utf8ToBytes(JSON.stringify(['getrich-example-mail-v1', ...key]))).slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = bytesToHex(bytes);
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-');
}

function byDate(message) {
  return `${message.date ?? ''}T${message.clock ?? '00:00'}`;
}

export function indexMailThreads(messages) {
  const groups = new Map();
  for (const message of messages) {
    const key = threadKey(message);
    if (!key || ['草稿', scheduledFolder].includes(message.folder)) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(message);
  }
  for (const group of groups.values()) group.sort((a, b) => byDate(a).localeCompare(byDate(b)));
  return groups;
}

export function readMailThread(index, message) {
  const isolatedFolders = ['废纸篓', '垃圾邮件', '草稿', scheduledFolder];
  const folder = message.folder;
  const members = index.get(threadKey(message)) ?? [];
  if (folder === '草稿' || folder === scheduledFolder) return [message];
  const visible = members.filter((member) =>
    isolatedFolders.includes(folder)
      ? member.folder === folder
      : !isolatedFolders.includes(member.folder),
  );
  return visible.length ? visible : [message];
}

export function groupMailRows(index, rows) {
  const buckets = new Map();
  for (const mail of rows) {
    const members = readMailThread(index, mail);
    const key = members.length > 1 ? members[0].id : mail.id;
    if (!buckets.has(key)) buckets.set(key, { members, visible: [] });
    buckets.get(key).visible.push(mail);
  }
  return Array.from(buckets.values(), ({ members, visible }) => {
    const latest = visible.reduce((a, b) => (byDate(a) >= byDate(b) ? a : b));
    return {
      mail: latest,
      count: members.length,
      unread: visible.some((item) => item.unread),
      ids: visible.map((item) => item.id),
    };
  });
}

// Keep the first and last two of the initial thread visible. Messages that
// arrive after that window must not fold messages the reader already sees.
export function splitThreadCards(messages, openedIds) {
  const newestOpenedIndex = messages.findLastIndex(({ id }) => openedIds.has(id));
  const middleEnd = newestOpenedIndex - 1;
  if (middleEnd <= 1) return { first: messages, middle: [], last: [] };
  return {
    first: messages.slice(0, 1),
    middle: messages.slice(1, middleEnd),
    last: messages.slice(middleEnd),
  };
}

function contactInitials(name) {
  return String(name || '')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => Array.from(part)[0] ?? '')
    .join('')
    .toUpperCase();
}

export function extractThreadParticipants(messages = [], ownAddress = '') {
  const own = String(ownAddress || '').trim().toLowerCase();
  const seen = new Map();
  const add = (name, email, isOwn = false) => {
    const cleanEmail = String(email || '').trim();
    const cleanName = String(name || '').trim() || cleanEmail;
    if (!cleanName && !cleanEmail) return;
    const key = (cleanEmail || cleanName).toLowerCase();
    const existing = seen.get(key);
    if (existing) {
      if (!existing.email && cleanEmail) existing.email = cleanEmail;
      if (existing.name === existing.email && cleanName && cleanName !== cleanEmail) {
        existing.name = cleanName;
        existing.initials = contactInitials(isOwn ? '我' : cleanName);
      }
      return;
    }
    const ownMatch = isOwn || (own && cleanEmail.toLowerCase() === own);
    const display = ownMatch ? '我' : cleanName;
    seen.set(key, {
      key,
      name: cleanName || display,
      display,
      email: cleanEmail,
      isOwn: ownMatch,
      initials: contactInitials(display),
    });
  };
  const addField = (value, fallbackName = '', isOutgoing = false) => {
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (!entry) continue;
        if (typeof entry === 'string') {
          const clean = entry.trim();
          add(fallbackName || clean, clean.includes('@') ? clean : '', isOutgoing);
        } else if (typeof entry === 'object') {
          add(entry.name || entry.email, entry.email, isOutgoing);
        }
      }
      return;
    }
    if (value && typeof value === 'object') {
      add(value.name || value.email, value.email, isOutgoing);
      return;
    }
    const list = String(value || '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    list.forEach((entry, index) => {
      const name = index === 0 && fallbackName ? fallbackName : entry;
      add(name, entry.includes('@') ? entry : '', isOutgoing && index === 0);
    });
  };
  for (const message of messages) {
    if (!message) continue;
    const outgoing = message.direction === 'outgoing';
    if (Array.isArray(message.from)) {
      addField(message.from, '', outgoing);
    } else {
      add(message.from, message.fromEmail || (outgoing ? ownAddress : ''), outgoing);
    }
    addField(message.to, typeof message.toName === 'string' ? message.toName : '', false);
    addField(message.cc, '', false);
  }
  return Array.from(seen.values());
}
