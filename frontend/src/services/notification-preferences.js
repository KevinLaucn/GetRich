export const notificationQuietDefaults = {
  quietHoursEnabled: false,
  quietHoursStart: '22:00',
  quietHoursEnd: '08:00',
};

export const notificationMailDefaults = {
  mailNotificationsEnabled: true,
  mailNotificationScope: 'all',
  mailNotificationPreview: true,
  mailNotificationSound: false,
};

export function mailAccountUnreadEnabled(profile, accountId) {
  const muted = profile.mutedUnreadMailAccountIds;
  return !(Array.isArray(muted) && muted.includes(accountId));
}

export function setMailAccountUnread(profile, accountId, enabled) {
  const muted = new Set(
    Array.isArray(profile.mutedUnreadMailAccountIds) ? profile.mutedUnreadMailAccountIds : [],
  );
  if (enabled) muted.delete(accountId);
  else muted.add(accountId);
  return { mutedUnreadMailAccountIds: [...muted] };
}

export const quietHourOptions = Array.from({ length: 24 }, (_, hour) => {
  const time = `${String(hour).padStart(2, '0')}:00`;
  return { value: time, label: time };
});

function localMinutes(time) {
  if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) return NaN;
  const [hour, minute] = time.split(':').map(Number);
  return hour * 60 + minute;
}

export function quietHoursActive(
  { quietHoursEnabled, quietHoursStart, quietHoursEnd },
  now = new Date(),
) {
  const start = localMinutes(quietHoursStart);
  const end = localMinutes(quietHoursEnd);
  if (!quietHoursEnabled || !Number.isFinite(start) || !Number.isFinite(end) || start === end) {
    return false;
  }
  const minute = now.getHours() * 60 + now.getMinutes();
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}
