import assert from 'node:assert/strict';
import test from 'node:test';
import {
  automaticMailAttachmentIds,
  loadDesignThumbnail,
  loadMailAttachmentImage,
  loadMailAttachmentPreview,
  mailAttachmentPreview,
} from '../../app/frontend/src/features/mail/mail-attachment-preview.ts';

const MiB = 1024 * 1024;
const entry = (filename, byteSize, contentType) => ({
  id: filename,
  filename,
  byteSize,
  contentType,
});
const png = new Blob(
  [
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAQ0KLbQAAAAASUVORK5CYII=',
      'base64',
    ),
  ],
  { type: 'image/png' },
);

test('one policy distinguishes directly previewable images, AI artboards and downloads', () => {
  assert.deepEqual(mailAttachmentPreview(entry('image.png', 68, ' Image/PNG ; charset=UTF-8')), {
    kind: 'raster',
    mime: 'image/png',
    directImage: true,
    thumbnailBytes: 68,
  });
  for (const [name, kind] of [
    ['brand.svg', 'svg'],
    ['art.tif', 'tiff'],
    ['logo.eps', 'eps'],
    ['cover.psd', 'psd'],
  ]) {
    const preview = mailAttachmentPreview(entry(name, 128));
    assert.equal(preview.kind, kind);
    assert.equal(preview.directImage, true);
  }
  assert.equal(mailAttachmentPreview(entry('logo.ai', 4)).directImage, false);
  assert.equal(mailAttachmentPreview(entry('logo.ai', 4)).thumbnailBytes, 4);
  assert.equal(mailAttachmentPreview(entry('proof.pdf', 4)).thumbnailBytes, 4);
  assert.equal(mailAttachmentPreview(entry('large.pdf', 8 * MiB + 1)).thumbnailBytes, null);
  assert.equal(mailAttachmentPreview(entry('large.png', 16 * MiB + 1)).directImage, false);
  assert.equal(mailAttachmentPreview(entry('manual.png', null)).directImage, true);
  assert.equal(mailAttachmentPreview(entry('manual.png', null)).thumbnailBytes, null);
});

test('design previews request derived images and refuse original attachment bytes', async () => {
  const signal = new AbortController().signal;
  const result = await loadDesignThumbnail(async (...args) => {
    assert.deepEqual(args, ['proof', signal, 200, true]);
    return new Blob(['%PDF-1.7'], { type: 'application/pdf' });
  }, 'proof', 'pdf', signal, 200);
  assert.deepEqual(result, { kind: 'unsupported' });
});

test('AI and EPS manual previews never substitute a derived WebP for a design original', async () => {
  const signal = new AbortController().signal;
  const derived = new Blob(['thumbnail'], { type: 'image/webp' });
  const requests = [];
  const load = async (id, _signal, maxBytes) => {
    requests.push([id, maxBytes]);
    return new Blob([id === 'illustration' ? '%PDF-1.7' : '%!PS'], { type: 'application/postscript' });
  };
  await assert.rejects(loadMailAttachmentImage(load, 'vector', 'eps', '', signal, derived), /不支持/);
  const artboard = await loadMailAttachmentPreview(load, 'illustration', 'ai', '', signal);
  assert.equal(artboard.kind, 'pdf-blob');
  assert.equal(artboard.blob.type, 'application/pdf');
  assert.deepEqual(requests, [['vector', 16 * MiB], ['illustration', 16 * MiB]]);
});

test('automatic previews respect per-format, total-byte and unique-item budgets', () => {
  const large = [entry('one.png', 4 * MiB), entry('two.tif', 7 * MiB)];
  assert.deepEqual(
    [
      ...automaticMailAttachmentIds([
        ...large,
        large[0],
        entry('oversize.svg', MiB + 1),
        entry('small.svg', MiB),
        entry('extra.png', 1),
      ]),
    ],
    ['one.png', 'two.tif', 'small.svg'],
  );
  const many = Array.from({ length: 10 }, (_, i) => entry(`${i}.png`, i + 1));
  assert.deepEqual(
    [...automaticMailAttachmentIds(many)],
    many.slice(0, 8).map(({ id }) => id),
  );
  const pdfs = Array.from({ length: 8 }, (_, i) => entry(`${i}.pdf`, 128));
  assert.equal(automaticMailAttachmentIds([...pdfs, entry('keep.png', 68)]).has('keep.png'), true);
});

test('manual previews pass the byte limit and reuse prepared thumbnails without a second fetch', async () => {
  const signal = new AbortController().signal;
  const calls = [];
  const load = async (...args) => {
    calls.push(args);
    return png;
  };
  const prepared = await loadMailAttachmentPreview(
    load,
    'one',
    'raster',
    'image/png',
    signal,
    png.size,
  );
  assert.equal(prepared.kind, 'image');
  assert.equal(
    await loadMailAttachmentImage(load, 'one', 'raster', 'image/png', signal, prepared.blob),
    prepared.blob,
  );
  assert.deepEqual(calls, [['one', signal, png.size]]);
  assert.equal(
    (await loadMailAttachmentImage(load, 'two', 'raster', 'image/png', signal)).type,
    'image/png',
  );
  assert.deepEqual(calls[1], ['two', signal, 16 * MiB]);
  await assert.rejects(
    loadMailAttachmentPreview(load, 'one', 'raster', 'image/png', signal, 4),
    /超过预览大小上限/,
  );
});

test('aborted preview starts no fetch and does not publish late bytes', async () => {
  const controller = new AbortController();
  await assert.rejects(
    loadMailAttachmentPreview(
      async () => {
        controller.abort();
        return png;
      },
      'one',
      'raster',
      'image/png',
      controller.signal,
    ),
    { name: 'AbortError' },
  );
  let calls = 0;
  await assert.rejects(
    loadMailAttachmentImage(
      async () => {
        calls++;
        return png;
      },
      'one',
      'raster',
      'image/png',
      controller.signal,
    ),
    { name: 'AbortError' },
  );
  assert.equal(calls, 0);
});
