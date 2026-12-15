const rasterImageTypes = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
]);

export function isPreviewableRasterImage(type: string): boolean {
  return rasterImageTypes.has(type.toLowerCase());
}
