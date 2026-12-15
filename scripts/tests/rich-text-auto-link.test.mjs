import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findRichAutoLink,
  wholeRichLink,
} from '../../app/frontend/src/components/editor/rich-text-auto-link.ts';

test('compose recognizes an email, absolute URL and bare common domain', () => {
  assert.equal(wholeRichLink(' studio+proof@example.com '), 'mailto:studio+proof@example.com');
  assert.equal(wholeRichLink('www.example.com'), 'https://www.example.com/');
  assert.equal(wholeRichLink('https://example.test/proof?q=2'), 'https://example.test/proof?q=2');
});

test('sentence punctuation is not part of the link', () => {
  assert.deepEqual(findRichAutoLink('看看：www.example.com，还有附件。'), {
    index: 3,
    length: 15,
    text: 'www.example.com',
    url: 'https://www.example.com/',
  });
  assert.equal(
    findRichAutoLink('样稿：https://example.test/a。附件 proof.pdf').url,
    'https://example.test/a',
  );
});

test('attachments and disallowed protocols are not links', () => {
  assert.equal(findRichAutoLink('请看 proof.pdf'), null);
  assert.equal(wholeRichLink('javascript:example.com'), null);
  assert.equal(wholeRichLink('ftp://example.com'), null);
  assert.equal(wholeRichLink('to: studio@example.com'), null);
});
