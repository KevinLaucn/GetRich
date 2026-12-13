// Use the same minute bucket as Chatwoot, not a rolling 60-second window.
const minuteBucket = (message) => {
  if (!message.dateTime?.includes('T')) return null;
  const time = Date.parse(message.dateTime);
  return Number.isFinite(time) ? Math.floor(time / 60_000) : null;
};

function groupsWithNext(first, next) {
  if (first.status === 'failed' || next.status === 'failed') return false;
  if (first.author !== next.author || first.day !== next.day) return false;
  if ((first.senderId ?? first.author) !== (next.senderId ?? next.author)) return false;
  const type = first.kind ?? 'text';
  if (type === 'template' || type !== (next.kind ?? 'text')) return false;
  const minute = minuteBucket(first);
  return minute !== null && minute === minuteBucket(next);
}

export function groupChatMessages(messages) {
  const groups = [];
  for (const message of messages) {
    const previous = groups.at(-1);
    if (previous && groupsWithNext(previous.at(-1), message)) previous.push(message);
    else groups.push([message]);
  }
  return groups;
}

// 展示规则：后端只需提供消息时间戳，不要生成或存储「今天」分隔线。
// 前端按本地日期分组；只有已经出现更早日期，才在今天第一组前标「今天」。
export function chatDayHeadings(groups) {
  let previousDay;
  let hasEarlierDay = false;
  let shownToday = false;
  return groups.map(([first]) => {
    const day = first.day;
    const changed = day !== previousDay;
    previousDay = day;
    if (!day || !changed) return null;
    if (day === '今天') {
      if (!hasEarlierDay || shownToday) return null;
      shownToday = true;
      return day;
    }
    if (day !== '日期未记录') hasEarlierDay = true;
    return day;
  });
}
