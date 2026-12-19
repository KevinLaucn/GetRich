import assert from 'node:assert/strict';
import test from 'node:test';
import {
  boundedMailImageDimension,
  inlineMailImageDimensions,
  mailImageLayoutDimensions,
} from '../../app/frontend/src/features/mail/mail-image-dimensions.ts';

const data = (format, header) => `data:image/${format};base64,${Buffer.from(header, 'hex').toString('base64')}`;

test('derives bounded geometry from declarations without inventing unknown remote ratios', () => {
  assert.equal(boundedMailImageDimension(' 320.5px '), 320.5);
  assert.equal(boundedMailImageDimension('72pt'), 96);
  for (const unsupported of ['auto', '75%', '11em', '-4px', '99999px', 'url(x)', '1e8', '1px 2px']) {
    assert.equal(boundedMailImageDimension(unsupported), undefined, unsupported);
  }
  assert.equal(mailImageLayoutDimensions(600), undefined);
  assert.equal(mailImageLayoutDimensions(16384, 1), undefined);
  assert.deepEqual(mailImageLayoutDimensions(600, 400), { width: 600, height: 400 });
  assert.deepEqual(mailImageLayoutDimensions(4096, 2048), { width: 2048, height: 1024 });
  assert.deepEqual(
    mailImageLayoutDimensions(320, undefined, { width: 640, height: 480 }),
    { width: 320, height: 240 },
  );
  assert.deepEqual(
    mailImageLayoutDimensions(undefined, 150, { width: 640, height: 480 }),
    { width: 200, height: 150 },
  );
  assert.deepEqual(
    mailImageLayoutDimensions(320, 200, { width: 640, height: 480 }),
    { width: 320, height: 200 },
  );
});

test('reads PNG, JPEG, GIF and the three WebP header variants without decoding image pixels', () => {
  const assets = [
    ['png', '89504e470d0a1a0a0000000d4948445200000280000001e00806000000000000'],
    ['jpeg', 'ffd8ffe100040000ffc200080801e0028003'],
    ['gif', '4749463839618002e001000000'],
    ['webp', '524946461600000057454250565038580a000000000000007f0200df0100'],
    ['webp', '524946461600000057454250565038200a0000000000009d012a8002e001'],
    ['webp', '5249464612000000574542505650384c050000002f7fc2770000'],
  ];
  for (const [format, header] of assets) {
    assert.deepEqual(inlineMailImageDimensions(data(format, header)), { width: 640, height: 480 }, `${format}: ${header}`);
  }
});

test('malformed, oversize and truncated headers provide no geometry', () => {
  for (const src of [
    'https://cdn.example.org/image.png',
    'data:image/png;base64,%%%%',
    data('png', '89504e470d0a1a0a0000000d49484452ffffffffffffffff'),
    data('jpeg', 'ffd8ffe1ffff0000ffc200080801e0028003'),
    data('webp', '524946461600000057454250565038580a000000000000007f02'),
    data('webp', '5249464612000000574542505650384c050000002f7fc2'),
    data('webp', '5249464600000000574542505650384c050000002f7fc277'),
    data('gif', '4749463839618002'),
    data('gif', '4749463839628002e001000000'),
  ]) assert.equal(inlineMailImageDimensions(src), undefined, src);
});
