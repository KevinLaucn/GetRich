import assert from 'node:assert/strict';
import test from 'node:test';
import { MailReaderPreparationCache } from '../../app/frontend/src/features/mail/mail-reader-preparation-cache.ts';

test('prepared mail reopens without reparsing and is isolated across reader instances and policy', () => {
  const reader = new MailReaderPreparationCache();
  const nextThread = new MailReaderPreparationCache();
  let parses = 0;
  const prepare = () => ++parses;
  assert.equal(reader.read('body', 'blocked', prepare), 1);
  assert.equal(reader.read('body', 'blocked', prepare), 1);
  assert.equal(reader.read('body', 'allowed', prepare), 2);
  assert.equal(reader.read('changed body', 'blocked', prepare), 3);
  assert.equal(nextThread.read('body', 'blocked', prepare), 4);
});

test('prepared mail cache bounds retained content and skips oversized input', () => {
  const reader = new MailReaderPreparationCache();
  let parses = 0;
  const prepare = () => ++parses;
  for (let index = 0; index < 5; index++) reader.read('body ' + index, 'blocked', prepare);
  assert.equal(reader.read('body 0', 'blocked', prepare), 6);
  const largeBody = 'x'.repeat(65 * 1024);
  assert.equal(reader.read(largeBody, 'blocked', prepare), 7);
  assert.equal(reader.read(largeBody, 'blocked', prepare), 8);
});
