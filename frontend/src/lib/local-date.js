const localDay = new Intl.DateTimeFormat('sv-SE', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export const dayKey = (date) => localDay.format(date);

export function dayAt(now, ago) {
  const day = new Date(now);
  day.setDate(day.getDate() - ago);
  return dayKey(day);
}
