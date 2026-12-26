import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizePastedImage, pastedImageMime } from '../../app/frontend/src/components/editor/pasted-image.ts';

const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
const gif = Buffer.from('47494638396101000100800000', 'hex');

test('recognizes real raster and TIFF clipboard signatures rather than an unreliable MIME label', () => {
  assert.equal(pastedImageMime(png), 'image/png');
  assert.equal(pastedImageMime(gif), 'image/gif');
  assert.equal(pastedImageMime(Buffer.from('49492a0008000000','hex')), 'image/tiff');
  assert.equal(pastedImageMime(Buffer.from('4d4d002a00000008','hex')), 'image/tiff');
  assert.equal(pastedImageMime(Buffer.from('<svg onload="x">')), null);
});

test('generic clipboard PNG bytes are retained without resampling or changing their hash', async () => {
  for (const type of ['', 'application/octet-stream', 'image/png']) {
    const source = new Blob([png], { type });
    const image = await normalizePastedImage(source);
    assert.equal(image.type, 'image/png');
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  }
});

test('rejects disguised and unsupported clipboard files before inserting any image', async () => {
  await assert.rejects(normalizePastedImage(new Blob([Buffer.from('<script>evil</script>')], { type: 'image/png' })), /unsupported_image/);
  await assert.rejects(normalizePastedImage(new Blob([gif], { type: 'image/jpeg' })), /unsupported_image/);
  await assert.rejects(normalizePastedImage(new Blob([new Uint8Array(16 * 1024 * 1024 + 1)], { type: 'image/tiff' })), /image_size_limit/);
});
