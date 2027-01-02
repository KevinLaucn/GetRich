import { createImageQueue } from '../../lib/image-queue.ts';

// Inline and attachment previews share a budget. Optional contact pictures
// have separate slots so slow avatars cannot delay images in the reader.
const queueReaderImage = createImageQueue(2);
export const queueMailPreview = <T>(signal: AbortSignal, read: () => Promise<T>) =>
  queueReaderImage(signal, read);
export const queueMailInlineImage = <T>(signal: AbortSignal, read: () => Promise<T>) =>
  queueReaderImage(signal, read, true);
export const queueMailContactPicture = createImageQueue(2);
