import { scheduledFolder } from '../mail-routing.ts';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

export interface MailContactLike {
  name?: string | null;
  email?: string | null;
}

export interface MailThreadItem {
  id: string;
  accountId?: string | null;
  threadId?: string | null;
  folder: string;
  date?: string | null;
  clock?: string | null;
  unread?: boolean;
  direction?: string | null;
  from?: string | MailContactLike[] | null;
  fromEmail?: string | null;
  to?: string | MailContactLike | MailContactLike[] | null;
  toName?: string | null;
  cc?: string | MailContactLike | MailContactLike[] | null;
}

function threadKey(message: MailThreadItem): string | null {
  return message.accountId && message.threadId
    ? JSON.stringify([message.accountId, message.threadId])
    : null;
}

export function demoThreadRouteId(message: MailThreadItem): string {
  const tk = threadKey(message);
  const own = !tk || ['草稿', scheduledFolder].includes(message.folder);
  const key = own ? ['message', message.accountId, message.id] : ['thread', tk];
  const bytes = sha256(utf8ToBytes(JSON.stringify(['getrich-example-mail-v1', ...key]))).slice(
    0,
    16,
  );
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = bytesToHex(bytes);
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-');
}

function byDate(message: MailThreadItem): string {
  return `${message.date ?? ''}T${message.clock ?? '00:00'}`;
}

export function indexMailThreads<T extends MailThreadItem>(messages: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const message of messages) {
    const key = threadKey(message);
    if (!key || ['草稿', scheduledFolder].includes(message.folder)) continue;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push(message);
  }
  for (const group of groups.values()) group.sort((a, b) => byDate(a).localeCompare(byDate(b)));
  return groups;
}

export function readMailThread<T extends MailThreadItem>(
  index: Map<string, T[]>,
  message: T,
): T[] {
  const isolatedFolders = ['废纸篓', '垃圾邮件', '草稿', scheduledFolder];
  const folder = message.folder;
  const tk = threadKey(message);
  const members = (tk ? index.get(tk) : undefined) ?? [];
  if (folder === '草稿' || folder === scheduledFolder) return [message];
  const visible = members.filter((member) =>
    isolatedFolders.includes(folder)
      ? member.folder === folder
      : !isolatedFolders.includes(member.folder),
  );
  return visible.length ? visible : [message];
}

export function groupMailRows<T extends MailThreadItem>(
  index: Map<string, T[]>,
  rows: T[],
): Array<{ mail: T; count: number; unread: boolean; ids: string[] }> {
  const buckets = new Map<string, { members: T[]; visible: T[] }>();
  for (const mail of rows) {
    const members = readMailThread(index, mail);
    const key = members.length > 1 ? members[0].id : mail.id;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { members, visible: [] };
      buckets.set(key, bucket);
    }
    bucket.visible.push(mail);
  }
  return Array.from(buckets.values(), ({ members, visible }) => {
    const latest = visible.reduce((a, b) => (byDate(a) >= byDate(b) ? a : b));
    return {
      mail: latest,
      count: members.length,
      unread: visible.some((item) => Boolean(item.unread)),
      ids: visible.map((item) => item.id),
    };
  });
}
