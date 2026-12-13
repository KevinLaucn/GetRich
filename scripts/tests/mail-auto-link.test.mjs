import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findMailAutoLink,
  wholeMailLink,
} from '../../frontend/src/components/editor/rich-text-auto-link.js';

test('compose recognizes an email, absolute URL and bare common domain', () => {
  assert.equal(wholeMailLink(' studio+proof@example.com '), 'mailto:studio+proof@example.com');
  assert.equal(wholeMailLink('www.example.com'), 'https://www.example.com/');
  assert.equal(wholeMailLink('https://example.test/proof?q=2'), 'https://example.test/proof?q=2');
});

test('sentence punctuation is not part of the link', () => {
  assert.deepEqual(findMailAutoLink('看看：www.example.com，还有附件。'), {
    index: 3,
    length: 15,
    text: 'www.example.com',
    url: 'https://www.example.com/',
  });
  assert.equal(
    findMailAutoLink('样稿：https://example.test/a。附件 proof.pdf').url,
    'https://example.test/a',
  );
});

test('attachments and disallowed protocols are not links', () => {
  assert.equal(findMailAutoLink('请看 proof.pdf'), null);
  assert.equal(wholeMailLink('javascript:example.com'), null);
  assert.equal(wholeMailLink('ftp://example.com'), null);
  assert.equal(wholeMailLink('to: studio@example.com'), null);
});
