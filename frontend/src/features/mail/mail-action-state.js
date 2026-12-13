// The single-message UI and bulk actions write the same local state fields.
export function mailActionFields(message, action) {
  switch (action) {
    case 'archive':
      return ['已归档', '草稿', '废纸篓'].includes(message.folder)
        ? null
        : { folder: '已归档', snoozeUntil: null };
    case 'restoreArchive':
      return { folder: '收件箱', snoozeUntil: null };
    case 'trash':
      return message.folder === '废纸篓'
        ? null
        : { folder: '废纸篓', previousFolder: message.folder, snoozeUntil: null };
    case 'restoreTrash':
      return message.folder !== '废纸篓'
        ? null
        : { folder: message.previousFolder || '收件箱', previousFolder: null, snoozeUntil: null };
    case 'read':
      return message.unread ? { unread: false } : null;
    case 'unread':
      return message.unread ? null : { unread: true };
    case 'star':
      return message.star ? null : { star: true };
    case 'unstar':
      return message.star ? { star: false } : null;
    default:
      return null;
  }
}

export function applyMailBatch(messages, targetIds, action) {
  let count = 0;
  const rows = messages.map((message) => {
    if (!targetIds.has(message.id)) return message;
    const fields = mailActionFields(message, action);
    if (!fields) return message;
    count++;
    return { ...message, ...fields };
  });
  return { rows, count };
}
