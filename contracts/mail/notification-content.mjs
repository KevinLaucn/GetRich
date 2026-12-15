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
