export function splitRfc5322Addresses(value?: string | null): string[] {
  const input = (value || '').replace(/\r?\n[ \t]+/g, ' ');
  if (!input.trim()) return [];
  const entries: string[] = [];
  let current = '';
  let inQuotes = false;
  let escaped = false;
  let commentDepth = 0;
  let inAngle = false;

  const pushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed) entries.push(trimmed);
    current = '';
  };

  for (const ch of input) {
    if (escaped) {
      if (commentDepth === 0) current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && (inQuotes || commentDepth > 0)) {
      escaped = true;
      if (commentDepth === 0) current += ch;
      continue;
    }
    if (inQuotes) {
      if (ch === '"') inQuotes = false;
      if (commentDepth === 0) current += ch;
      continue;
    }
    if (ch === '"' && commentDepth === 0) {
      inQuotes = true;
      current += ch;
      continue;
    }
    if (ch === '(') {
      commentDepth += 1;
      continue;
    }
    if (ch === ')') {
      if (commentDepth > 0) commentDepth -= 1;
      continue;
    }
    if (commentDepth > 0) {
      continue;
    }
    if (ch === '<') {
      inAngle = true;
      current += ch;
      continue;
    }
    if (ch === '>') {
      inAngle = false;
      current += ch;
      continue;
    }
    if (!inAngle && ch === ':') {
      // RFC 5322 group prefix (`Team: a@x.com, b@y.com;`)
      current = '';
      continue;
    }
    if (!inAngle && (ch === ',' || ch === ';')) {
      pushCurrent();
      continue;
    }
    current += ch;
  }
  pushCurrent();
  return entries;
}

export function addressKey(value: string): string {
  const trimmed = value.trim();
  const lt = trimmed.lastIndexOf('<');
  const gt = trimmed.lastIndexOf('>');
  if (lt !== -1 && gt > lt) {
    return trimmed.slice(lt + 1, gt).trim().toLowerCase();
  }
  return trimmed.toLowerCase();
}

export function mailRecipients(value?: string | null): string[] {
  return splitRfc5322Addresses(value);
}
