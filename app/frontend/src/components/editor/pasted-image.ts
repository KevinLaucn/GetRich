type PasteImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'image/tiff';

const maxClipboardImageBytes = 16 * 1024 * 1024;

/** Clipboard MIME can be empty or generic. Check the original bytes instead of a filename. */
export function pastedImageMime(bytes: Uint8Array): PasteImageMime | null {
  const starts = (...signature: number[]) =>
    bytes.length >= signature.length && signature.every((value, index) => bytes[index] === value);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0x47, 0x49, 0x46, 0x38, 0x37, 0x61) || starts(0x47, 0x49, 0x46, 0x38, 0x39, 0x61)) {
    return 'image/gif';
  }
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes.length >= 12 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  if (starts(0x49, 0x49, 0x2a, 0x00) || starts(0x4d, 0x4d, 0x00, 0x2a)) return 'image/tiff';
  return null;
}

export async function normalizePastedImage(original: Blob, signal?: AbortSignal): Promise<Blob> {
  if (original.size > maxClipboardImageBytes) throw new Error('image_size_limit');
  signal?.throwIfAborted();
  const actual = pastedImageMime(new Uint8Array(await original.slice(0, 12).arrayBuffer()));
  const declared = original.type.toLowerCase();
  if (!actual || (declared && declared !== 'application/octet-stream' &&
      declared !== actual && !(actual === 'image/tiff' && declared === 'image/x-tiff'))) {
    throw new Error('unsupported_image');
  }
  if (actual !== 'image/tiff') {
    // No raster resampling or encoding: preserve exactly the bytes supplied by the clipboard.
    return original.slice(0, original.size, actual);
  }
  // macOS applications can place TIFF in the clipboard. Use the existing bounded
  // decoder off the main thread to produce a lossless PNG; never silently take
  // one frame of a multi-page document or resize the screenshot.
  const { decodeTiffToPngBlob } = await import('../../lib/image-preview.ts');
  const png = await decodeTiffToPngBlob(await original.arrayBuffer(), signal, true);
  if (!png) throw new Error('unsupported_image');
  return png;
}
