import { digestPixel } from '../../integrations/nylas/mail-tracking.mjs';

const pixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=',
  'base64',
);
export function createMailOpenPixel(recordOpen) {
  return async (req, res) => {
    const match = /^\/mail-open\/([A-Za-z0-9_-]{43})\.png$/.exec(req.url ?? '');
    if (!match || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404, { 'Cache-Control': 'no-store' }).end();
      return;
    }
    if (req.method === 'GET') {
      // Never retain IPs, headers, recipient identity or the raw tracking token.
      try {
        await recordOpen(digestPixel(match[1]));
      } catch {
        // Fail closed for the database, while returning the same harmless image.
      }
    }
    res
      .writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': pixel.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      })
      .end(req.method === 'GET' ? pixel : undefined);
  };
}
