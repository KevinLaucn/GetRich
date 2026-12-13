import test from 'node:test';
import assert from 'node:assert/strict';
import { chatStates, chatChannelNames, matchesChat, normalizeChat } from '../../frontend/src/features/chat/chat-state.js';
import { chatSeed } from '../../frontend/src/services/mock/chat-fixtures.js';

test('legacy chat statuses migrate without losing replies', () => {
  const replies = [{ text: 'Proof attached' }];
  assert.deepEqual(normalizeChat({ folder: '已结束', replies }), { status: 'resolved', channel: 'web', replies });
  assert.equal(normalizeChat({ folder: '接待中', status: 'pending' }).status, 'pending');
});
test('each demo channel and each sidebar status has matching conversations', () => {
  const records = chatSeed.map(normalizeChat);
  for (const id of Object.keys(chatChannelNames)) assert(records.some(x => x.channel === id));
  for (const state of Object.keys(chatStates)) assert(records.some(x => matchesChat(x, 'all', state, '')));
  assert.deepEqual(records.filter(x => matchesChat(x, 'instagram', 'pending', ' MAYA ')).map(x => x.id), ['LT-IG-02']);
  assert(!records.some(x => matchesChat(x, 'facebook', 'pending', 'Maya')));
});

test('avatar tone is deterministic across views and uses different fixture identities', async () => {
  const { chatAvatarTone } = await import('../../frontend/src/components/common/chat-avatar.js');
  const { chatIdentity } = await import('../../frontend/src/features/chat/chat-state.js');
  const rows = chatSeed.map(normalizeChat);
  const tones = rows.map(x => chatAvatarTone(chatIdentity(x)).join('/'));
  assert.equal(new Set(tones).size, rows.length);
  assert.deepEqual(chatAvatarTone(chatIdentity(rows[0])), chatAvatarTone(chatIdentity({ ...rows[0], from: 'New name' })));
});
test('demo conversation precedes local replies and preserves legacy replies', async () => {
  const { chatMessages } = await import('../../frontend/src/features/chat/chat-state.js');
  const { demoChatHistory } = await import('../../frontend/src/services/mock/chat-histories.js');
  const record = { ...chatSeed[0], replies: ['legacy reply', { text: 'latest reply' }] };
  const rows = chatMessages(record, demoChatHistory(record.id));
  assert.deepEqual([...new Set(rows.map(x => x.day))], ['昨天', '今天', '日期未记录']);
  assert(rows.some(x => x.author === 'visitor' && x.id.startsWith('demo-')));
  assert.equal(rows.at(-2).text, 'legacy reply');
  assert.equal(rows.at(-1).text, 'latest reply');
});

test('read receipts require an explicit website recipient-read event', async () => {
  const { chatReadReceipt } = await import('../../frontend/src/features/chat/chat-state.js');
  const marked = { author: 'operator', mockReadByVisitor: true };
  assert.equal(chatReadReceipt('web', marked), 'read');
  assert.equal(chatReadReceipt('web', { ...marked, mockReadByVisitor: false }), 'unread');
  assert.equal(chatReadReceipt('web', { author: 'operator' }), null);
  assert.equal(chatReadReceipt('web', { ...marked, author: 'visitor' }), null);
  for (const channel of ['instagram', 'facebook', 'wechat']) assert.equal(chatReadReceipt(channel, marked), null);
});

test('detailed chat time has Chinese month, day and 12-hour clock without inventing missing data', async () => {
  const { chatTime } = await import('../../frontend/src/lib/chat-time.js');
  const now = new Date(2026, 11, 12, 14);
  const sentAt = new Date(2026, 11, 12, 13, 28).toISOString();
  assert.equal(chatTime({ sentAt }, now).label, '12月12日 下午1:28');
  assert.equal(chatTime({ sentAt }, now).time, '13:28');
  assert.equal(chatTime({ date: '2026-12-11', time: '09:05' }, now).label, '12月11日 上午9:05');
  assert.equal(chatTime({ date: '2026-12-11' }, now).label, '12月11日');
  assert.equal(chatTime({ time: '13:28' }, now).label, '下午1:28');
  assert.equal(chatTime({ time: '13:28' }, now).dateTime, undefined);
});

test('visitor metadata only comes from matching website fixture sessions', async () => {
  const { websiteVisitorSession } = await import('../../frontend/src/services/mock/chat-visitor-sessions.js');
  assert(websiteVisitorSession({ id: 'LT-001', channel: 'web' })?.entryPage.endsWith('/handmade-paper'));
  assert.equal(websiteVisitorSession({ id: 'LT-001', channel: 'instagram' }), null);
  assert.equal(websiteVisitorSession({ id: 'LT-004', channel: 'web' }), null);
});

test('same-minute adjacent chat messages group without merging their content', async () => {
  const { groupChatMessages } = await import('../../frontend/src/features/chat/chat-grouping.js');
  const base = { author: 'operator', day: '今天', senderId: 'studio' };
  const one = { ...base, dateTime: '2026-12-12T13:50:02+08:00' };
  const two = { ...base, dateTime: '2026-12-12T13:50:59+08:00' };
  assert.deepEqual(groupChatMessages([one, two]).map(g => g.length), [2]);
  for (const next of [
    { ...two, dateTime: '2026-12-12T13:51:00+08:00' },
    { ...two, senderId: 'other' },
    { ...two, author: 'visitor' },
    { ...two, status: 'failed' },
    { ...two, kind: 'image' },
    { ...two, dateTime: undefined },
  ]) assert.deepEqual(groupChatMessages([one, next]).map(g => g.length), [1, 1]);
  assert.deepEqual(groupChatMessages([one, { ...two, author: 'visitor' }, two]).map(g => g.length), [1, 1, 1]);
});

test('chat attachments have bounded local limits and only raster types preview', async () => {
  const { chatAttachmentSelection, maxChatFileBytes, maxChatFiles, canPreviewChatImage } =
    await import('../../frontend/src/features/chat/chat-attachments.js');
  const file = { name: 'sample.png', type: 'image/png', size: maxChatFileBytes };
  assert.deepEqual(chatAttachmentSelection([], [file, file, file]), { valid: [file, file], rejected: 1 });
  assert.equal(chatAttachmentSelection([], [{ ...file, size: maxChatFileBytes + 1 }, { ...file, size: 0 }]).rejected, 2);
  assert.equal(chatAttachmentSelection([], Array(maxChatFiles + 1).fill({ ...file, size: 10 })).valid.length, maxChatFiles);
  assert.equal(canPreviewChatImage('image/svg+xml'), false);
  assert.equal(canPreviewChatImage('image/png'), true);
});

test('private chat notes stay separate from public replies and never get a read receipt', async () => {
  const { chatMessages, chatReadReceipt } = await import('../../frontend/src/features/chat/chat-state.js');
  const now = new Date('2026-12-12T14:10:00+08:00');
  const record = {
    time: '12:30', body: '访客咨询',
    replies: [{ text: '公开回复', sentAt: '2026-12-12T14:01:00+08:00' }],
    internalNotes: [{ text: '内部备注', sentAt: '2026-12-12T14:02:00+08:00' }],
  };
  const messages = chatMessages(record, [], now);
  assert.deepEqual(messages.map(m => m.text), ['访客咨询', '公开回复', '内部备注']);
  assert.equal(messages.at(-1).kind, 'private-note');
  assert.equal(chatReadReceipt('web', { ...messages.at(-1), mockReadByVisitor: true }), null);
  assert.deepEqual(chatMessages(record, [], now, false).map(m => m.text), ['访客咨询', '公开回复']);
});

test('today is a date boundary, not a heading for a single-day conversation', async () => {
  const { chatDayHeadings } = await import('../../frontend/src/features/chat/chat-grouping.js');
  const groups = (...days) => days.map(day => [{ day }]);
  assert.deepEqual(chatDayHeadings(groups('今天', '今天')), [null, null]);
  assert.deepEqual(chatDayHeadings(groups('昨天', '今天', '今天')), ['昨天', '今天', null]);
  assert.deepEqual(chatDayHeadings(groups('12月8日', '昨天', '今天')), ['12月8日', '昨天', '今天']);
  assert.deepEqual(chatDayHeadings(groups('日期未记录', '今天')), ['日期未记录', null]);
});

test('conversation display numbers pad to four digits without truncation or changing IDs', async () => {
  const { formatChatConversationNumber } = await import('../../frontend/src/features/chat/chat-state.js');
  assert.equal(formatChatConversationNumber(438), '#0438');
  assert.equal(formatChatConversationNumber(10000), '#10000');
  assert.equal(formatChatConversationNumber('10001'), '#10001');
  assert.equal(formatChatConversationNumber('LT-001'), '');
  assert.equal(formatChatConversationNumber(undefined), '');
  assert.equal(chatSeed.find(x => x.id === 'LT-001')?.displayNumber, 438);
  assert.equal(new Set(chatSeed.map(x => x.displayNumber)).size, chatSeed.length);
});
