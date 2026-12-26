import { inlineMailImageDimensions } from './mail-image-dimensions.ts';

const rasterImageTypes = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
]);

const svgTypes = new Set(['image/svg+xml']);
const tiffTypes = new Set(['image/tiff', 'image/x-tiff']);
const epsTypes = new Set([
  'application/postscript',
  'application/eps',
  'application/x-eps',
  'image/eps',
  'image/x-eps',
]);
const aiTypes = new Set(['application/illustrator', 'application/vnd.adobe.illustrator']);
const psdTypes = new Set([
  'image/vnd.adobe.photoshop',
  'application/x-photoshop',
  'application/photoshop',
  'application/psd',
  'image/psd',
]);

export type AttachmentPreviewKind = 'raster' | 'svg' | 'tiff' | 'eps' | 'ai' | 'psd' | 'pdf' | 'other';

export function isPreviewableRasterImage(type: string): boolean {
  return rasterImageTypes.has(type.trim().toLowerCase());
}

function fileExtension(filename?: string | null): string {
  if (!filename) return '';
  const idx = filename.lastIndexOf('.');
  return idx >= 0 ? filename.slice(idx + 1).trim().toLowerCase() : '';
}

export function classifyAttachmentPreview(
  contentType?: string | null,
  filename?: string | null,
): AttachmentPreviewKind {
  const mime = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
  const ext = fileExtension(filename);

  if (isPreviewableRasterImage(mime)) return 'raster';
  if (svgTypes.has(mime) || ext === 'svg') return 'svg';
  if (tiffTypes.has(mime) || ext === 'tif' || ext === 'tiff') return 'tiff';
  if (ext === 'ai' || aiTypes.has(mime)) return 'ai';
  if (ext === 'eps' || epsTypes.has(mime)) return 'eps';
  if (ext === 'psd' || psdTypes.has(mime)) return 'psd';
  if (mime === 'application/pdf' || ext === 'pdf') return 'pdf';
  if ((!mime || mime === 'application/octet-stream') && ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif'].includes(ext)) return 'raster';
  return 'other';
}

/**
 * 清洗 SVG 矢量文本：移除可执行脚本、foreignObject、事件属性及外部网络引用，确保可在 <img> 中安全预览。
 */
export function sanitizeSvgForPreview(svgText: string): string | null {
  if (typeof DOMParser === 'undefined' || typeof XMLSerializer === 'undefined') {
    return null;
  }
  const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  const root = doc.documentElement;
  if (!root || root.tagName.toLowerCase() !== 'svg' || doc.querySelector('parsererror')) {
    return null;
  }
  doc
    .querySelectorAll('script, foreignObject, iframe, object, embed, audio, video')
    .forEach((node) => node.remove());

  const elements = [root, ...Array.from(root.querySelectorAll('*'))];
  for (const el of elements) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim().toLowerCase();
      if (name.startsWith('on')) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (
        (name === 'href' || name === 'xlink:href' || name === 'src') &&
        (val.startsWith('javascript:') ||
          val.startsWith('vbscript:') ||
          val.startsWith('http://') ||
          val.startsWith('https://') ||
          val.startsWith('//') ||
          val.startsWith('data:text/html'))
      ) {
        el.removeAttribute(attr.name);
      }
    }
  }
  return new XMLSerializer().serializeToString(root);
}

/** 检查 AI / PDF 头部前 1024 字节是否包含 %PDF- 兼容画板流。 */
export function hasPdfHeader(bytes: Uint8Array): boolean {
  const len = Math.min(bytes.length, 1024);
  for (let i = 0; i <= len - 5; i++) {
    if (
      bytes[i] === 0x25 &&
      bytes[i + 1] === 0x50 &&
      bytes[i + 2] === 0x44 &&
      bytes[i + 3] === 0x46 &&
      bytes[i + 4] === 0x2d
    ) {
      return true;
    }
  }
  return false;
}

/** 从 DOS Binary EPS 头部（C5 D0 D3 C6）提取内嵌 TIFF 预览字节切片。 */
export function extractEpsTiffSlice(buffer: ArrayBuffer): ArrayBuffer | null {
  if (buffer.byteLength < 30) return null;
  const dv = new DataView(buffer);
  if (
    dv.getUint8(0) !== 0xc5 ||
    dv.getUint8(1) !== 0xd0 ||
    dv.getUint8(2) !== 0xd3 ||
    dv.getUint8(3) !== 0xc6
  ) {
    return null;
  }
  const tiffOffset = dv.getUint32(20, true);
  const tiffLength = dv.getUint32(24, true);
  if (tiffOffset === 0 || tiffLength === 0 || tiffOffset + tiffLength > buffer.byteLength) {
    return null;
  }
  return buffer.slice(tiffOffset, tiffOffset + tiffLength);
}

/** 从 Adobe PSD（8BPS）Image Resources 区提取内嵌 JPEG 缩略图（资源 ID 0x040C / 1036）。 */
export function extractPsdThumbnailJpeg(buffer: ArrayBuffer): ArrayBuffer | null {
  if (buffer.byteLength < 34) return null;
  const dv = new DataView(buffer);
  // '8BPS'
  if (dv.getUint32(0, false) !== 0x38425053) return null;
  let offset = 26;
  // Color Mode Data length
  if (offset + 4 > buffer.byteLength) return null;
  const colorModeLen = dv.getUint32(offset, false);
  offset += 4 + colorModeLen;
  // Image Resources length
  if (offset + 4 > buffer.byteLength) return null;
  const resourcesLen = dv.getUint32(offset, false);
  offset += 4;
  const resourcesEnd = Math.min(offset + resourcesLen, buffer.byteLength);

  while (offset + 12 <= resourcesEnd) {
    // '8BIM'
    if (dv.getUint32(offset, false) !== 0x3842494d) break;
    offset += 4;
    const resourceId = dv.getUint16(offset, false);
    offset += 2;
    const nameLen = dv.getUint8(offset);
    // Pascal string padded to even length including the 1-byte length prefix
    offset += 1 + nameLen + ((1 + nameLen) % 2);
    if (offset + 4 > resourcesEnd) break;
    const dataLen = dv.getUint32(offset, false);
    offset += 4;
    const dataEnd = offset + dataLen;
    if (dataEnd > resourcesEnd) break;

    // 0x040C (1036): Photoshop 5.0+ thumbnail resource (28-byte header + raw JPEG)
    if (resourceId === 0x040c && dataLen > 28) {
      const format = dv.getUint32(offset, false);
      if (format === 1) {
        return buffer.slice(offset + 28, dataEnd);
      }
    }
    offset = dataEnd + (dataLen % 2);
  }
  return null;
}

export async function decodeTiffToPngBlob(tiffBuffer: ArrayBuffer, signal?: AbortSignal, singleFrame = false): Promise<Blob | null> {
  signal?.throwIfAborted();
  if (typeof Worker === 'undefined') return null;
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./tiff-preview.worker.ts', import.meta.url), { type: 'module' });
    } catch {
      resolve(null);
      return;
    }
    const cleanup = () => {
      worker.terminate();
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    };
    const abort = () => { cleanup(); reject(signal?.reason); };
    const timer = setTimeout(() => { cleanup(); resolve(null); }, 5000);
    signal?.addEventListener('abort', abort, { once: true });
    worker.onmessage = ({ data }: MessageEvent<Blob | null>) => { cleanup(); resolve(data); };
    worker.onerror = () => { cleanup(); resolve(null); };
    worker.postMessage({ buffer: tiffBuffer, singleFrame }, [tiffBuffer]);
  });
}

// Inspect the compressed header, not a full decoded image or canvas. AVIF
// relies on the browser decoder; all formats still obey the byte limit.
async function rasterWithinPixelBudget(blob: Blob, providedMime: string): Promise<boolean> {
  const supportedHeader = /^(image\/(?:png|jpeg|gif|webp))$/.exec(providedMime);
  if (!supportedHeader) return true;
  const headerLimit = providedMime === 'image/jpeg' ? 64 * 1024 : 64;
  const bytes = new Uint8Array(await blob.slice(0, headerLimit).arrayBuffer());
  let binary = '';
  for (let start = 0; start < bytes.length; start += 8192) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
  }
  const dimensions = inlineMailImageDimensions(`data:${supportedHeader[1]};base64,${btoa(binary)}`);
  return Boolean(dimensions && dimensions.width * dimensions.height <= 32 * 1024 * 1024);
}

export type PreparedAttachmentPreview =
  | { kind: 'image'; blob: Blob; badge?: string }
  | { kind: 'pdf-blob'; blob: Blob; badge?: string }
  | { kind: 'unsupported'; badge?: string };

/**
 * 将原始附件 Blob 转换为安全可预览的图像/PDF 资源，供邮件附件缩略图与大图灯箱复用。
 */
export async function prepareAttachmentPreview(
  original: Blob,
  kind: AttachmentPreviewKind,
  mimeType: string,
  signal?: AbortSignal,
): Promise<PreparedAttachmentPreview> {
  signal?.throwIfAborted();
  if (original.size > 16 * 1024 * 1024) return { kind: 'unsupported' };
  if (kind === 'raster') {
    if (!(await rasterWithinPixelBudget(original, mimeType))) return { kind: 'unsupported' };
    return { kind: 'image', blob: original.slice(0, original.size, mimeType) };
  }
  if (kind === 'svg') {
    const text = await original.text();
    const safeSvg = sanitizeSvgForPreview(text);
    if (!safeSvg) return { kind: 'unsupported', badge: 'SVG' };
    return { kind: 'image', blob: new Blob([safeSvg], { type: 'image/svg+xml' }), badge: 'SVG' };
  }
  if (kind === 'tiff') {
    const buf = await original.arrayBuffer();
    const png = await decodeTiffToPngBlob(buf, signal);
    return png ? { kind: 'image', blob: png, badge: 'TIFF' } : { kind: 'unsupported', badge: 'TIFF' };
  }
  if (kind === 'eps') {
    const buf = await original.arrayBuffer();
    const tiffSlice = extractEpsTiffSlice(buf);
    if (tiffSlice) {
      const png = await decodeTiffToPngBlob(tiffSlice, signal);
      if (png) return { kind: 'image', blob: png, badge: 'EPS' };
    }
    return { kind: 'unsupported', badge: 'EPS' };
  }
  if (kind === 'ai') {
    const head = new Uint8Array(await original.slice(0, 1024).arrayBuffer());
    if (hasPdfHeader(head)) {
      return {
        kind: 'pdf-blob',
        blob: original.slice(0, original.size, 'application/pdf'),
        badge: 'AI',
      };
    }
    const buf = await original.arrayBuffer();
    const tiffSlice = extractEpsTiffSlice(buf);
    if (tiffSlice) {
      const png = await decodeTiffToPngBlob(tiffSlice, signal);
      if (png) return { kind: 'image', blob: png, badge: 'AI' };
    }
    return { kind: 'unsupported', badge: 'AI' };
  }
  if (kind === 'psd') {
    const buf = await original.arrayBuffer();
    const jpeg = extractPsdThumbnailJpeg(buf);
    const thumb = jpeg && new Blob([jpeg], { type: 'image/jpeg' });
    return thumb && await rasterWithinPixelBudget(thumb, 'image/jpeg')
      ? { kind: 'image', blob: thumb, badge: 'PSD' }
      : { kind: 'unsupported', badge: 'PSD' };
  }
  return { kind: 'unsupported' };
}
