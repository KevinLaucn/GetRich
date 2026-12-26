import { createLocalAttachmentStore } from '@/lib/local-attachment-store';

export interface StagedMailAttachmentState {
  id?: string;
  sha256?: string;
  authGeneration?: number;
  contentType?: string;
  status: 'uploading' | 'uploaded' | 'error' | 'legacy-inline';
  progress: number;
  error?: string;
}

export interface LocalMailAttachment {
  id: string;
  name: string;
  size: number;
  file?: File;
  staged?: StagedMailAttachmentState;
}

export type LocalMailAttachmentEntry = LocalMailAttachment;

export const maxLocalAttachmentBytes = 10 * 1024 * 1024;
export const {
  storeLocalAttachments, removeLocalAttachments, readLocalAttachment, downloadLocalAttachment,
} = createLocalAttachmentStore('facai-demo-mail');
