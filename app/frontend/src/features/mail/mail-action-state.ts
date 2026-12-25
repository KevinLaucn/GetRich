export interface MailActionMessage {
  id: string;
  folder: string;
  previousFolder?: string | null;
  unread?: boolean;
  star?: boolean;
  snoozeUntil?: number | null;
}

export type MailBatchAction =
  | 'archive'
  | 'restoreArchive'
  | 'trash'
  | 'restoreTrash'
  | 'read'
  | 'unread'
  | 'star'
  | 'unstar';

export function mailActionFields(
  message: MailActionMessage,
  action: MailBatchAction | string,
): Partial<MailActionMessage> | null {
  switch (action) {
    case 'archive':
      return ['已归档', '草稿', '废纸篓'].includes(message.folder)
        ? null
        : { folder: '已归档', snoozeUntil: null };
    case 'restoreArchive':
      return message.folder === '已归档' ? { folder: '收件箱', snoozeUntil: null } : null;
    case 'trash':
      return message.folder === '废纸篓'
        ? null
        : { folder: '废纸篓', previousFolder: message.folder, snoozeUntil: null };
    case 'restoreTrash':
      return message.folder !== '废纸篓'
        ? null
        : { folder: '收件箱', previousFolder: null, snoozeUntil: null };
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

export function applyMailBatch<T extends MailActionMessage>(
  messages: T[],
  targetIds: Set<string>,
  action: MailBatchAction | string,
): { rows: T[]; count: number } {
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
