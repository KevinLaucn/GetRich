import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultMailAccount } from '../../app/frontend/src/features/mail/data/mail-accounts.ts';
import { mailSeed } from '../../app/frontend/src/features/mail/data/mail-fixtures.ts';

test('all demo messages provide consistent sender and recipient identities', () => {
  const fixture = mailSeed(new Date(2026, 11, 13, 12));
  const address = defaultMailAccount.email;
  assert.equal(new Set(fixture.map(({ id }) => id)).size, fixture.length);
  for (const { id, fromEmail, to, toName, direction, body } of fixture) {
    assert.match(fromEmail, /^[^@]+@[^@]+\.example$/, id);
    assert.match(to, /^[^@]+@[^@]+\.example$/, id);
    assert.notEqual(fromEmail, to, id);
    assert.ok(toName && body, id);
    assert.equal(direction === 'outgoing' ? fromEmail : to, address, id);
  }
});
