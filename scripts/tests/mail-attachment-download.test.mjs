import assert from 'node:assert/strict';
import test from 'node:test';
import { unzipSync } from 'fflate';
import {
  formatMailAttachmentSize,
  makeMailAttachmentZip,
} from '../../app/frontend/src/features/mail/mail-attachment-download.ts';
import {
  classifyAttachmentPreview,
  extractEpsTiffSlice,
  extractPsdThumbnailJpeg,
  hasPdfHeader,
} from '../../app/frontend/src/lib/image-preview.ts';

test('all attachments are stored once using portable flat names and exact bytes', async () => {
  const names = ['../logo.png', '../Logo.PNG', 'CON.txt', '档案.pdf'];
  const files = names.map((filename, i) => ({ filename, id: String(i), byteSize: 2 }));
  const zip = await makeMailAttachmentZip(
    files,
    async (id) => new Blob([Uint8Array.of(0, Number(id))]),
    new AbortController().signal,
  );
  const data = unzipSync(new Uint8Array(await zip.arrayBuffer()));
  assert.deepEqual(Object.keys(data), ['_logo.png', '_Logo (2).PNG', '_CON.txt', '档案.pdf']);
  assert.deepEqual([...data['档案.pdf']], [0, 3]);
  assert.equal(formatMailAttachmentSize(1536), '1.5 KB');
  assert.equal(formatMailAttachmentSize(0), '0 B');
});

test('rejects limits before downloading and stops after a failure or cancellation', async () => {
  const controller = new AbortController();
  let requests = 0;
  const fail = async () => {
    requests++;
    throw new Error('offline');
  };
  const entry = { filename: 'doc.pdf', id: '1' };
  await assert.rejects(
    makeMailAttachmentZip([{ ...entry, byteSize: 65 * 1024 ** 2 }], fail, controller.signal),
    /请单独下载/,
  );
  assert.equal(requests, 0);
  await assert.rejects(makeMailAttachmentZip([entry, entry], fail, controller.signal), /offline/);
  controller.abort();
  await assert.rejects(makeMailAttachmentZip([entry], fail, controller.signal), {
    name: 'AbortError',
  });
  assert.equal(requests, 1);
});

test('classifies design formats and extracts embedded AI/EPS/PSD previews', () => {
  assert.equal(classifyAttachmentPreview('image/svg+xml', 'qr.svg'), 'svg');
  assert.equal(classifyAttachmentPreview('application/octet-stream', 'artwork.eps'), 'eps');
  assert.equal(classifyAttachmentPreview('application/postscript', 'print.ai'), 'ai');
  assert.equal(classifyAttachmentPreview('', 'mockup.psd'), 'psd');
  assert.equal(classifyAttachmentPreview('image/tiff', 'scan.tif'), 'tiff');
  assert.equal(classifyAttachmentPreview('image/png', 'logo.png'), 'raster');

  assert.equal(hasPdfHeader(new TextEncoder().encode('%PDF-1.6\n')), true);
  assert.equal(hasPdfHeader(new TextEncoder().encode('%!PS-Adobe-3.0')), false);

  // DOS Binary EPS header (C5 D0 D3 C6) with embedded TIFF slice at offset 30, len 4
  const eps = new Uint8Array(34);
  eps.set([0xc5, 0xd0, 0xd3, 0xc6], 0);
  const epsView = new DataView(eps.buffer);
  epsView.setUint32(20, 30, true);
  epsView.setUint32(24, 4, true);
  eps.set([0x49, 0x49, 0x2a, 0x00], 30);
  const tiff = extractEpsTiffSlice(eps.buffer);
  assert.ok(tiff);
  assert.deepEqual([...new Uint8Array(tiff)], [0x49, 0x49, 0x2a, 0x00]);

  // Minimal PSD with 8BIM 0x040C JPEG thumbnail resource
  const psd = new Uint8Array(78);
  const psdView = new DataView(psd.buffer);
  psdView.setUint32(0, 0x38425053, false); // 8BPS
  psdView.setUint32(26, 0, false); // color mode len = 0
  psdView.setUint32(30, 44, false); // image resources len = 44
  psdView.setUint32(34, 0x3842494d, false); // 8BIM
  psdView.setUint16(38, 0x040c, false); // 1036 thumbnail
  psd[40] = 0; // empty pascal name (padded to 2 bytes -> 40..42)
  psdView.setUint32(42, 32, false); // data len = 28 header + 4 jpeg bytes (46..78)
  psdView.setUint32(46, 1, false); // kJpegRGB
  psd.set([0xff, 0xd8, 0xff, 0xd9], 78 - 4);
  const jpeg = extractPsdThumbnailJpeg(psd.buffer);
  assert.ok(jpeg);
  assert.deepEqual([...new Uint8Array(jpeg)], [0xff, 0xd8, 0xff, 0xd9]);
});
