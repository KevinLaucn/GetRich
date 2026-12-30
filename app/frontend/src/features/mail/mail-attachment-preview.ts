import {
  classifyAttachmentPreview,
  prepareAttachmentPreview,
  type AttachmentPreviewKind,
} from '../../lib/image-preview.ts';

export interface ProviderAttachmentEntry {
  id?: string;
  filename: string;
  contentType?: string;
  byteSize?: number | null;
}

export type MailAttachmentLoader = (
  id: string,
  signal: AbortSignal,
  maxBytes?: number,
) => Promise<Blob>;

export type MailThumbnailLoader = (
  id: string,
  signal: AbortSignal,
  maxSourceBytes: number,
  derivedOnly: boolean,
) => Promise<Blob>;

const MiB = 1024 * 1024;
export const manualPreviewLimit = 16 * MiB;
const automaticBatchLimit = 12 * MiB;
const automaticCountLimit = 8;

export function usesDerivedDesignThumbnail(kind: AttachmentPreviewKind) {
  return kind === 'pdf' || kind === 'eps' || kind === 'ai';
}

export function mailAttachmentPreview(entry: ProviderAttachmentEntry) {
  const mime = entry.contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
  const kind = classifyAttachmentPreview(mime, entry.filename);
  const size = entry.byteSize ?? 0;
  // AI may yield an image or a PDF artboard. Don't send a file of unknown
  // output type to the image-only lightbox until it has been prepared.
  const directImage =
    Boolean(entry.id) &&
    size <= manualPreviewLimit &&
    kind !== 'ai' &&
    kind !== 'pdf' &&
    kind !== 'other';
  const automaticLimit = (kind === 'raster' ? 4 : kind === 'svg' ? 1 : 8) * MiB;
  const thumbnailBytes =
    (directImage || (entry.id && usesDerivedDesignThumbnail(kind))) && size > 0 && size <= automaticLimit
      ? size
      : null;
  return { kind, mime, directImage, thumbnailBytes };
}

export async function loadDesignThumbnail(
  load: MailThumbnailLoader,
  id: string,
  kind: AttachmentPreviewKind,
  signal: AbortSignal,
  maxSourceBytes: number,
) {
  signal.throwIfAborted();
  const thumbnail = await load(id, signal, maxSourceBytes, true);
  signal.throwIfAborted();
  if (thumbnail.type !== 'image/webp' || thumbnail.size > 512 * 1024) {
    return { kind: 'unsupported' } as const;
  }
  const prepared = await prepareAttachmentPreview(thumbnail, 'raster', 'image/webp', signal);
  signal.throwIfAborted();
  return prepared.kind === 'image'
    ? { ...prepared, badge: kind.toUpperCase() }
    : prepared;
}
export function automaticMailAttachmentIds(entries: ProviderAttachmentEntry[]) {
  const ids = new Set<string>();
  let remaining = automaticBatchLimit;
  // Adding PDF cards must not crowd out the previously eligible previews.
  const existingPreviews: ProviderAttachmentEntry[] = [];
  const pdfPreviews: ProviderAttachmentEntry[] = [];
  for (const entry of entries) {
    const { kind } = mailAttachmentPreview(entry);
    (kind === 'pdf' ? pdfPreviews : existingPreviews).push(entry);
  }
  for (const entry of [...existingPreviews, ...pdfPreviews]) {
    if (ids.size === automaticCountLimit) break;
    if (!entry.id || ids.has(entry.id)) continue;
    const { thumbnailBytes } = mailAttachmentPreview(entry);
    if (thumbnailBytes === null || thumbnailBytes > remaining) continue;
    ids.add(entry.id);
    remaining -= thumbnailBytes;
  }
  return ids;
}

export async function loadMailAttachmentPreview(
  load: MailAttachmentLoader,
  id: string,
  kind: AttachmentPreviewKind,
  mime: string,
  signal: AbortSignal,
  maxBytes = manualPreviewLimit,
) {
  signal.throwIfAborted();
  const original = await load(id, signal, maxBytes);
  signal.throwIfAborted();
  if (original.size > maxBytes) throw new Error('附件超过预览大小上限。');
  const prepared = await prepareAttachmentPreview(original, kind, mime, signal);
  signal.throwIfAborted();
  return prepared;
}

export async function loadMailAttachmentImage(
  load: MailAttachmentLoader,
  id: string,
  kind: AttachmentPreviewKind,
  mime: string,
  signal: AbortSignal,
  cached?: Blob,
) {
  signal.throwIfAborted();
  // Design cards carry only a server-derived WebP. An explicit preview must
  // decode the original, even if the card has already been painted.
  if (cached && !usesDerivedDesignThumbnail(kind)) return cached;
  const prepared = await loadMailAttachmentPreview(load, id, kind, mime, signal);
  if (prepared.kind === 'image') return prepared.blob;
  throw new Error('不支持直接预览该格式');
}
