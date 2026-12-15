import { createLocalAttachmentStore } from '@/lib/local-attachment-store';

export interface LocalMailAttachment {
  id: string;
  name: string;
  size: number;
  file?: File;
}

export type LocalMailAttachmentEntry = LocalMailAttachment;

export const maxLocalAttachmentBytes = 10 * 1024 * 1024;
export const {
  storeLocalAttachments, removeLocalAttachments, readLocalAttachment, downloadLocalAttachment,
} = createLocalAttachmentStore('facai-demo-mail');
