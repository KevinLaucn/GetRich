/** The preview endpoint is a bounded fallback, not a durable event feed.
 * Each result must be keyed by the individual mail (not its containing thread). */
export interface PreviewWatermark {
  time: number;
  ids: ReadonlySet<string>;
}
export function advanceNotificationPreview<T extends { id: string; timestamp: number }>(
  prior: PreviewWatermark | undefined,
  messages: readonly T[],
  now = Math.floor(Date.now() / 1000),
): { watermark: PreviewWatermark; fresh: T[] } {
  const newest = Math.max(prior?.time ?? (messages.length ? 0 : now), ...messages.map(({ timestamp }) => timestamp));
  const ids = new Set(prior?.time === newest ? prior.ids : []);
  for (const message of messages) {
    if (message.timestamp === newest) ids.add(message.id);
  }
  const fresh = !prior
    ? []
    : messages.filter(({ id, timestamp }) => timestamp > prior.time || (timestamp === prior.time && !prior.ids.has(id)))
      .sort((a, b) => a.timestamp - b.timestamp);
  return { watermark: { time: newest, ids }, fresh };
}
