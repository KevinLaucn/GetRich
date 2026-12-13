export const scheduledFolder = '已安排日程';

const localClockFormat = new Intl.DateTimeFormat('zh-CN', {
  month: 'long',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function localScheduleDate(day, hours, minutes) {
  if (!day || !/^\d{1,2}$/.test(hours) || !/^\d{1,2}$/.test(minutes)) return null;
  const h = Number(hours);
  const m = Number(minutes);
  if (h > 23 || m > 59) return null;
  const date = new Date(day);
  date.setHours(h, m, 0, 0);
  // Reject skipped local times at a daylight-saving transition, rather than
  // silently shifting the time the user picked.
  return date.getHours() === h && date.getMinutes() === m ? date : null;
}

export function utcOffsetLabel(offsetMinutes) {
  const minutes = Math.abs(offsetMinutes);
  if (minutes === 0) return 'UTC+0';
  const whole = Math.floor(minutes / 60);
  const fraction = minutes % 60;
  return `UTC${offsetMinutes < 0 ? '−' : '+'}${whole}${fraction ? ':' + String(fraction).padStart(2, '0') : ''}`;
}

export function formatLocalSchedule(date) {
  return `${localClockFormat.format(date)} · ${utcOffsetLabel(-date.getTimezoneOffset())}`;
}

export function mailScheduleChoices(now = new Date()) {
  const later = new Date(now);
  later.setMinutes(later.getMinutes() + 60);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  return [
    { key: 'hour', label: '1 小时后', at: later.getTime() },
    { key: 'tomorrow', label: '明天 09:00', at: tomorrow.getTime() },
  ];
}

export function dueLocalMail(rows, now, sentFields) {
  let changed = false;
  const next = rows.map((message) => {
    if (
      message.folder !== scheduledFolder ||
      !(message.scheduleAt > 0 && message.scheduleAt <= now)
    )
      return message;
    changed = true;
    return { ...message, ...sentFields, folder: '已发送', scheduleAt: null };
  });
  return changed ? next : rows;
}
