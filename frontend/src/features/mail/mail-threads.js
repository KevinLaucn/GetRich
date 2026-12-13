import { scheduledFolder } from './mail-schedule.js';

function threadKey(message) {
  return message.accountId && message.threadId
    ? JSON.stringify([message.accountId, message.threadId])
    : null;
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
