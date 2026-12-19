const maxZipBytes = 64 * 1024 * 1024;
const maxZipFiles = 100;
const zipLimitMessage = '附件过多或体积过大，请单独下载。';

export function formatMailAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const unit = bytes < 1024 ** 2 ? 'KB' : 'MB';
  const value = bytes / (unit === 'KB' ? 1024 : 1024 ** 2);
  return `${new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 }).format(value)} ${unit}`;
}

export async function makeMailAttachmentZip(
  entries: { id?: string; filename: string; byteSize?: number | null }[],
  load: (id: string, signal: AbortSignal) => Promise<Blob>,
  signal: AbortSignal,
): Promise<Blob> {
  if (
    entries.length > maxZipFiles ||
    entries.reduce((sum, entry) => sum + (entry.byteSize ?? 0), 0) > maxZipBytes
  ) {
    throw new Error(zipLimitMessage);
  }
  const { Zip, ZipPassThrough } = await import('fflate');
  const chunks: ArrayBuffer[] = [];
  const seen = new Set<string>();
  let total = 0;
  const zip = new Zip((error, data) => {
    if (error) throw error;
    // Copy only the emitted view; never include bytes outside its offset and length.
    chunks.push(new Uint8Array(data).buffer);
  });
  try {
    for (const entry of entries) {
      signal.throwIfAborted();
      if (!entry.id) throw new Error('部分附件暂不可下载。');
      const file = await load(entry.id, signal);
      signal.throwIfAborted();
      total += file.size;
      if (total > maxZipBytes) throw new Error(zipLimitMessage);
      // Flat archive entries only. Preserve duplicate names without overwriting previous files.
      const clean =
        [...entry.filename]
          .slice(0, 160)
          .join('')
          .replace(/[\x00-\x1F\x7F/\\:*?"<>|]/g, '_')
          .replace(/^[. ]+|[. ]+$/g, '') || '附件';
      const dot = clean.lastIndexOf('.');
      const stem = dot > 0 ? clean.slice(0, dot) : clean;
      const ext = dot > 0 ? clean.slice(dot) : '';
      const safeStem = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(stem)
        ? '_' + stem
        : stem;
      let name = safeStem + ext;
      for (let suffix = 2; seen.has(name.normalize('NFC').toLowerCase()); suffix++)
        name = `${safeStem} (${suffix})${ext}`;
      seen.add(name.normalize('NFC').toLowerCase());
      const part = new ZipPassThrough(name);
      zip.add(part);
      const stream = file.stream().getReader();
      try {
        for (;;) {
          signal.throwIfAborted();
          const next = await stream.read();
          if (next.done) break;
          part.push(next.value);
        }
        part.push(new Uint8Array(), true);
      } finally {
        await stream.cancel();
      }
    }
    signal.throwIfAborted();
    zip.end();
    return new Blob(chunks, { type: 'application/zip' });
  } catch (error) {
    zip.terminate();
    throw error;
  }
}
