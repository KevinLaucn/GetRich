import { createLocalAttachmentStore } from '@/lib/local-attachment-store';

export const maxLocalAttachmentBytes = 10 * 1024 * 1024;
export const {
  storeLocalAttachments, removeLocalAttachments, readLocalAttachment, downloadLocalAttachment,
} = createLocalAttachmentStore('facai-demo-mail');
