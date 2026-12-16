const formatterCache = new Map<string, Intl.DateTimeFormat>();
const relativeCache = new Map<string, Intl.RelativeTimeFormat>();
const MAX_CACHE = 128;

export function getCachedDateTimeFormat(
  locale: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = `${locale}|${JSON.stringify(options)}`;
  let fmt = formatterCache.get(key);
  if (!fmt) {
    if (formatterCache.size >= MAX_CACHE) {
      const oldest = formatterCache.keys().next().value;
      if (oldest !== undefined) formatterCache.delete(oldest);
    }
    fmt = new Intl.DateTimeFormat(locale, options);
    formatterCache.set(key, fmt);
  }
  return fmt;
}

export function getCachedRelativeTimeFormat(
  locale: string,
  options: Intl.RelativeTimeFormatOptions = { numeric: 'auto' },
): Intl.RelativeTimeFormat {
  const key = `${locale}|${JSON.stringify(options)}`;
  let fmt = relativeCache.get(key);
  if (!fmt) {
    if (relativeCache.size >= MAX_CACHE) {
      const oldest = relativeCache.keys().next().value;
      if (oldest !== undefined) relativeCache.delete(oldest);
    }
    fmt = new Intl.RelativeTimeFormat(locale, options);
    relativeCache.set(key, fmt);
  }
  return fmt;
}

export function resolveEffectiveTimeZone(configured?: string | null): string {
  const candidate = configured && configured !== 'device' ? configured.trim() : '';
  const target = candidate || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  try {
    getCachedDateTimeFormat('en-US', { timeZone: target }).format(0);
    return target;
  } catch {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  }
}
