import { createLocalAttachmentStore } from '../../lib/local-attachment-store.js';

export const chatAttachmentStore = createLocalAttachmentStore('facai-demo-chat');
export const maxChatFileBytes = 10 * 1024 * 1024;
export const maxChatMessageBytes = 20 * 1024 * 1024;
export const maxChatFiles = 5;
const previewableTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif']);

export function canPreviewChatImage(type) {
  return previewableTypes.has(type);
}

export function chatAttachmentSelection(current, files) {
  const valid = [];
  let total = current.reduce((bytes, item) => bytes + item.size, 0);
  let rejected = 0;
  for (const file of files) {
    if (
      !file.size || file.size > maxChatFileBytes ||
      current.length + valid.length >= maxChatFiles || total + file.size > maxChatMessageBytes
    ) {
      rejected++;
      continue;
    }
    total += file.size;
    valid.push(file);
  }
  return { valid, rejected };
}

export function chatAttachmentEntry(file) {
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  return { id, name: file.name || '附件', size: file.size, type: file.type, file };
}

export function chatAttachmentSummary(attachments) {
  if (!attachments?.length) return '';
  if (attachments.length === 1 && canPreviewChatImage(attachments[0].type)) return '[图片]';
  return '[附件 ' + attachments.length + ' 个]';
}
