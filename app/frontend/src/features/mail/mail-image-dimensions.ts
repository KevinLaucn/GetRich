export interface MailImageDimensions {
  width: number;
  height: number;
}

const headerBytes = 64 * 1024;
const maxDimension = 16_384;
const maxArea = 64 * 1024 * 1024;
const maxLayoutDimension = 2048;

export function boundedMailImageDimension(value?: string | null): number | undefined {
  const match = /^(\d{1,5}(?:\.\d{1,4})?)(px|pt)?$/i.exec(value?.trim() ?? '');
  if (!match) return undefined;
  const pixels = Number(match[1]) * (match[2]?.toLowerCase() === 'pt' ? 4 / 3 : 1);
  return pixels >= 1 && pixels <= maxDimension ? pixels : undefined;
}

export function mailImageLayoutDimensions(
  width?: number,
  height?: number,
  intrinsic?: MailImageDimensions,
): MailImageDimensions | undefined {
  const ratio = intrinsic ? intrinsic.width / intrinsic.height : undefined;
  width ??= height && ratio ? height * ratio : intrinsic?.width;
  height ??= width && ratio ? width / ratio : intrinsic?.height;
  if (
    !width || !height ||
    width > maxDimension || height > maxDimension ||
    width * height > maxArea ||
    width / height > 32 || height / width > 32
  ) return undefined;
  const scale = Math.min(1, maxLayoutDimension / width, maxLayoutDimension / height);
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

function jpegDimensions(header: string): MailImageDimensions | undefined {
  const byte = (i: number) => header.charCodeAt(i);
  if (byte(0) !== 0xff || byte(1) !== 0xd8) return undefined;
  let cursor = 2;
  while (cursor + 4 <= header.length) {
    if (byte(cursor++) !== 0xff) return undefined;
    while (byte(cursor) === 0xff) ++cursor;
    const marker = byte(cursor++);
    // Never parse scan data or step past a truncated header segment.
    if (marker === 0xda || marker === 0xd9) return undefined;
    const size = byte(cursor) * 256 + byte(cursor + 1);
    if (!(size >= 2) || cursor + size > header.length) return undefined;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      if (size < 8) return undefined;
      return {
        height: byte(cursor + 3) * 256 + byte(cursor + 4),
        width: byte(cursor + 5) * 256 + byte(cursor + 6),
      };
    }
    cursor += size;
  }
  return undefined;
}

export function inlineMailImageDimensions(src: string): MailImageDimensions | undefined {
  const match = /^data:image\/(png|jpeg|gif|webp);base64,/i.exec(src);
  if (!match) return undefined;
  const type = match[1].toLowerCase();
  const budget = type === 'jpeg' ? headerBytes : 30;
  let header: string;
  try {
    header = atob(src.slice(match[0].length, match[0].length + Math.ceil(budget / 3) * 4));
  } catch {
    return undefined;
  }
  const byte = (i: number) => header.charCodeAt(i);
  const le = (i: number, n: number) =>
    Array.from({ length: n }, (_, delta) => byte(i + delta) * 256 ** delta)
      .reduce((sum, value) => sum + value, 0);
  const be32 = (i: number) => byte(i) * 2 ** 24 + byte(i + 1) * 2 ** 16 + byte(i + 2) * 256 + byte(i + 3);
  let size: MailImageDimensions | undefined;
  if (
    type === 'png' && header.startsWith('\x89PNG\r\n\x1a\n') &&
    be32(8) === 13 && header.slice(12, 16) === 'IHDR'
  ) {
    size = { width: be32(16), height: be32(20) };
  } else if (type === 'gif' && /^GIF8[79]a/.test(header)) {
    size = { width: le(6, 2), height: le(8, 2) };
  } else if (type === 'jpeg') {
    size = jpegDimensions(header);
  } else if (type === 'webp' && header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP') {
    const chunk = header.slice(12, 16);
    const length = le(16, 4);
    if (!(le(4, 4) >= 12 + length + (length % 2))) return undefined;
    if (chunk === 'VP8X' && length === 10) {
      size = { width: le(24, 3) + 1, height: le(27, 3) + 1 };
    } else if (
      chunk === 'VP8 ' && length >= 10 &&
      (byte(20) & 1) === 0 && header.slice(23, 26) === '\x9d\x01\x2a'
    ) {
      size = { width: le(26, 2) & 0x3fff, height: le(28, 2) & 0x3fff };
    } else if (chunk === 'VP8L' && length >= 5 && header.length >= 25 && byte(20) === 0x2f) {
      size = {
        width: 1 + (byte(21) | ((byte(22) & 0x3f) << 8)),
        height: 1 + ((byte(22) >> 6) | (byte(23) << 2) | ((byte(24) & 0xf) << 10)),
      };
    }
  }
  return size &&
    Number.isInteger(size.width) && Number.isInteger(size.height) &&
    size.width > 0 && size.height > 0 &&
    size.width <= maxDimension && size.height <= maxDimension && size.width * size.height <= maxArea
    ? size : undefined;
}
