import { canRecoverUnboundMailDrafts, localMailDraftStore, type UnboundMailDraft } from './local-mail-drafts';
import { makeMailAttachmentZip } from './mail-attachment-download';

/**
 * Export a single orphan draft without writing it to any mailbox. All original
 * IDs and uncertain send markers remain evidence in the archive, not inputs
 * to the Gmail send or draft APIs. Preserve Blob/File bytes separately because
 * JSON.stringify would otherwise silently serialize them as empty objects.
 */
export async function exportUnboundMailDraft(
  owner: string,
  entry: UnboundMailDraft,
  signal: AbortSignal,
): Promise<Blob> {
  signal.throwIfAborted();
  if (!canRecoverUnboundMailDrafts()) throw new Error('旧本机草稿缺少可验证的服务器归属。');
  const row = await localMailDraftStore(owner, entry.mailbox).get(entry.id);
  signal.throwIfAborted();
  if (!canRecoverUnboundMailDrafts()) throw new Error('旧本机草稿缺少可验证的服务器归属。');
  if (!row || row.updatedAt !== entry.updatedAt) {
    throw new Error('本机草稿已更改，请重新查看。');
  }
  const files = new Map<string, Blob>();
  const metadata = JSON.stringify({
    format: 'getrich-local-mail-draft-v1',
    mailbox: entry.mailbox,
    // Never interpret a missing Gmail Sent record as permission to retry.
    pendingSend: Boolean(row.composer.retryPayload?.requestKey),
    draft: row,
  }, (_key, value: unknown) => {
    if (!(value instanceof Blob)) return value;
    const path = `attachment-${files.size + 1}.bin`;
    files.set(path, value);
    return {
      archiveFile: path,
      name: value instanceof File ? value.name : undefined,
      type: value.type,
      size: value.size,
      lastModified: value instanceof File ? value.lastModified : undefined,
    };
  }, 2);
  files.set('draft.json', new Blob([metadata], { type: 'application/json' }));
  return makeMailAttachmentZip(
    [...files].map(([id, file]) => ({ id, filename: id, byteSize: file.size })),
    async (id) => {
      const file = files.get(id);
      if (!file) throw new Error('附件不可读取。');
      return file;
    },
    signal,
  );
}
