export function addressKey(value) {
  return (value.match(/<([^>]+)>/)?.[1] || value).trim().toLowerCase();
}

export function mailRecipients(value) {
  return (value || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function addMailRecipients(existing, newValue) {
  const next = mailRecipients(existing);
  const additions = mailRecipients(newValue.replace(/[;\r\n]+/g, ','));
  if (
    !additions.every((entry) =>
      /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>.]+$/.test(recipientIdentity(entry).email),
    )
  )
    return null;
  const seen = new Set(next.map(addressKey));
  for (const entry of additions) {
    const key = addressKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(entry);
  }
  return next.join(', ');
}

export function hasMailAddress(value) {
  return mailRecipients(value).some((entry) => Boolean(recipientIdentity(entry).email));
}

export function recipientIdentity(value, names = {}) {
  const match = value.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  const email = (match?.[2] || value).trim();
  const name =
    match?.[1] || (Object.hasOwn(names, addressKey(email)) ? names[addressKey(email)] : '');
  return email.includes('@') ? { name, email } : { name: name || value, email: '' };
}

export function replyRecipientNames(message) {
  const names = {};
  if (message.fromEmail && message.from) names[addressKey(message.fromEmail)] = message.from;
  if (message.toName && message.toName !== '我') {
    const list = mailRecipients(message.to);
    if (list.length === 1) names[addressKey(list[0])] = message.toName;
  }
  return names;
}

export function mailRecipientDirectory(messages, ownAddress) {
  const directory = new Map();
  for (const message of messages) {
    if (['草稿', '定时发送', '废纸篓', '垃圾邮件'].includes(message.folder)) continue;
    for (const [email, name] of Object.entries(replyRecipientNames(message))) {
      if (!email.includes('@') || email === addressKey(ownAddress)) continue;
      if (!directory.has(email)) directory.set(email, name);
    }
  }
  return Object.fromEntries(directory);
}

export function replyRecipients(message, ownAddress, { replyAll = true } = {}) {
  const outgoing = message.direction === 'outgoing' || message.folder === '已发送';
  const seen = new Set([addressKey(ownAddress)]);
  const unique = (entries) =>
    entries.filter((entry) => {
      const key = addressKey(entry);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  if (!replyAll) {
    const primary = outgoing
      ? mailRecipients(message.to).slice(0, 1)
      : mailRecipients(message.replyTo || message.fromEmail || message.from).slice(0, 1);
    return {
      to: unique(primary).join(', '),
      cc: '',
    };
  }
  return {
    to: unique([
      ...(outgoing ? [] : mailRecipients(message.replyTo || message.fromEmail || message.from)),
      ...mailRecipients(message.to),
    ]).join(', '),
    cc: unique(mailRecipients(message.cc)).join(', '),
  };
}
