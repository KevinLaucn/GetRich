import UTIF from 'utif';

const maxTiffPixels = 16 * 1024 * 1024;

self.onmessage = async ({ data: { buffer: data, singleFrame } }: MessageEvent<{ buffer: ArrayBuffer; singleFrame: boolean }>) => {
  try {
    const frames = UTIF.decode(data);
    if (singleFrame && frames.length !== 1) {
      self.postMessage(null);
      return;
    }
    const frame = frames[0];
    const width = frame?.t256?.[0];
    const height = frame?.t257?.[0];
    if (
      typeof width !== 'number' || typeof height !== 'number' ||
      !Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 || width > 8192 || height > 8192 ||
      width * height > maxTiffPixels || typeof OffscreenCanvas === 'undefined'
    ) {
      self.postMessage(null);
      return;
    }
    UTIF.decodeImage(data, frame);
    const rgba = UTIF.toRGBA8(frame);
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx || rgba.length !== width * height * 4) {
      self.postMessage(null);
      return;
    }
    ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
    self.postMessage(await canvas.convertToBlob({ type: 'image/png' }));
  } catch {
    self.postMessage(null);
  }
};
