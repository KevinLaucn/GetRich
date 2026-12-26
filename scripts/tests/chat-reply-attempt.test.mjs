import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chatReplyAttemptStorageKey, chatReplyFingerprint,
  loadChatReplyAttempts, saveChatReplyAttempts, loadChatReplyLedger, saveChatReplyLedger,
} from '../../app/frontend/src/features/chat/chat-reply-attempt.ts';

test('reply retry metadata uses a scope-bound fingerprint, not message text, and reload preserves the key', async () => {
  const data = new Map();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: (key) => data.delete(key),
  }});
  try {
    const scopeA = 'https://one.example::alice@example.com::live';
    const scopeB = 'https://two.example::bob@example.com::live';
    const a = chatReplyAttemptStorageKey(scopeA, 'account', 'conversation');
    const b = chatReplyAttemptStorageKey(scopeB, 'account', 'conversation');
    const text = ' private reply 中文 ';
    const digest = await chatReplyFingerprint(a, text);
    const key = crypto.randomUUID();
    assert.equal(digest.length, 64);
    assert.equal(await chatReplyFingerprint(a, text.trim()), digest);
    assert.notEqual(await chatReplyFingerprint(b, text), digest);
    assert.notEqual(await chatReplyFingerprint(a, 'a changed reply'), digest);
    assert.ok(saveChatReplyAttempts(a, new Map([[digest, key]])));
    assert.ok(!JSON.stringify([...data]).includes(text.trim()));
    assert.equal(loadChatReplyAttempts(a).get(digest), key);
    assert.equal(loadChatReplyAttempts(b).size, 0);
    // A second outstanding draft cannot overwrite the first uncertain key.
    const second = await chatReplyFingerprint(a, 'second draft');
    const pending = loadChatReplyAttempts(a);
    pending.set(second, crypto.randomUUID());
    assert.ok(saveChatReplyAttempts(a, pending));
    assert.equal(loadChatReplyAttempts(a).get(digest), key);
    pending.delete(digest);
    assert.ok(saveChatReplyAttempts(a, pending));
    assert.equal(loadChatReplyAttempts(a).size, 1);
    assert.ok(saveChatReplyAttempts(a, new Map()));
    assert.equal(data.has(a), false);
    const authGeneration = crypto.randomUUID();
    assert.ok(saveChatReplyLedger(a, new Map([[digest, { key, authGeneration }]])));
    assert.deepEqual(loadChatReplyLedger(a).get(digest), { key, authGeneration });
    assert.equal(loadChatReplyAttempts(a).get(digest), key, 'legacy reader preserves UUID');
    assert.ok(!JSON.stringify([...data]).includes(text.trim()));
    assert.equal(loadChatReplyLedger(b).size, 0);
    assert.ok(saveChatReplyLedger(a, new Map()));
    assert.equal(data.has(a), false);
    data.set(a, JSON.stringify([[digest, 'unsafe'], ['not a hash', key]]));
    assert.equal(loadChatReplyAttempts(a).size, 0);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'sessionStorage', descriptor);
    else delete globalThis.sessionStorage;
  }
});
