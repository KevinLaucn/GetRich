// Shared by the workbench, mail preview API, and Web Push worker. Inputs are preview metadata only.
const genericTitle = '收到新邮件';
const genericBody = '您有一封新邮件。';
const previewText = (value, limit) =>
  typeof value === 'string'
    ? Array.from(value.replace(/\s+/g, ' ').trim()).slice(0, limit).join('')
    : '';

export function mailNotificationContent(profile, { sender, subject, snippet } = {}) {
  if (profile.mailNotificationPreview === false) {
    return { title: genericTitle, subtitle: '', description: genericBody, body: genericBody };
  }
  const title = previewText(sender, 120) || genericTitle;
  const subtitle = previewText(subject, 180);
  const summary = previewText(snippet, 240);
  const description = summary || genericBody;
  return {
    title,
    subtitle,
    description,
    body: [subtitle, summary].filter(Boolean).join('\n') || genericBody,
  };
}

export function newestMailNotification(results) {
  if (results.length && results.every((entry) => entry.status === 'rejected'))
    throw new Error('Mail preview could not be loaded.');
  return (
    results
      .flatMap((entry) =>
        entry.status === 'fulfilled'
          ? entry.value.messages.map((message) => ({
              ...message,
              accountId: entry.value.accountId,
            }))
          : [],
      )
      .sort((a, b) => b.timestamp - a.timestamp)[0] ?? null
  );
}

// Compatibility-safe marker: summaries use an empty mail-thread target and a
// fixed server-generated count-only payload. Never trust arbitrary preview
// strings to bypass the user's disabled-preview preference.
export function recoveredMailSummaryContent(event) {
  if (event?.kind !== 'mail_new' || event.path !== '/app/mail' ||
      event.target?.type !== 'mail_thread' || event.target.threadId !== '' ||
      event.title !== '邮件同步恢复' || typeof event.description !== 'string') return null;
  const match = /^已同步 ([1-9][0-9]{0,3}) 封离线期间的新邮件。$/u.exec(event.description);
  const count = match ? Number(match[1]) : 0;
  if (count < 4 || count > 1000) return null;
  return { title: '邮件同步恢复', description: `已同步 ${count} 封离线期间的新邮件。` };
}
