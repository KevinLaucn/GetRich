import test from 'node:test';
import assert from 'node:assert/strict';
import { chatStates, normalizeChat } from '../../app/frontend/src/lib/chat-record.ts';
import { findChatMessageIds, matchesChat } from '../../app/frontend/src/services/chat/chat-state.ts';
import { chatChannelForTab, chatTabsForConnectedChannels } from '../../app/frontend/src/config/chat-channels.ts';
import { chatSeed } from '../../app/frontend/src/services/mock/chat-fixtures.ts';
import { exampleChatHistory, exampleChatVisitorSession, loadExampleConversations, saveExampleConversations, sortExampleConversations } from '../../app/frontend/src/services/chat-example-store.ts';

test('chat message find treats multiple words as one literal phrase and returns loaded matches in history order', () => {
  const messages = [
    { id: 'old', text: 'Blue foil cards' },
    { id: 'nonadjacent', text: 'Blue matte foil cards' },
    { id: 'mixed-case', text: 'Need BLUE FOIL please.' },
    { id: 'empty' },
    { id: 'literal', text: 'Price [USD] (net)' },
    { id: 'unicode', text: 'Cafe\u0301' },
  ];
  assert.deepEqual(findChatMessageIds(messages, ' blue foil '), ['old', 'mixed-case']);
  assert.deepEqual(findChatMessageIds(messages, 'foil'), ['old', 'nonadjacent', 'mixed-case']);
  assert.deepEqual(findChatMessageIds(messages, '[USD] (net)'), ['literal']);
  assert.deepEqual(findChatMessageIds(messages, 'Café'), ['unicode']);
  assert.deepEqual(findChatMessageIds(messages, '   '), []);
  assert.deepEqual(findChatMessageIds(messages, 'unknown'), []);
  assert.deepEqual(findChatMessageIds(messages.slice(1), 'blue foil'), ['mixed-case']);
});

test('a linked contact remains searchable by channel name and handle', () => {
  const record = { channel: 'instagram', status: 'open', from: 'CRM Person', participantName: 'Studio A', handle: 'StudioA123' };
  for (const value of ['CRM Person', 'studio a', 'studioa123']) {
    assert.ok(matchesChat(record, 'instagram', 'open', value));
  }
});

test('chat search matches inbox handles and formatted WhatsApp numbers within the selected channel', () => {
  const record = { channel: 'whatsapp', status: 'open', accountLabel: '+1 202 555 0146', handle: '+1 (202) 555-0182' };
  assert.ok(matchesChat(record, 'all', 'open', '12025550146'));
  assert.ok(matchesChat(record, 'whatsapp', 'open', '555 0182'));
  assert.ok(!matchesChat(record, 'instagram', 'open', '0146'));
  assert.ok(!matchesChat(record, 'whatsapp', 'open', '12345678'));
  assert.ok(matchesChat({ ...record, channel: 'instagram', accountLabel: '@Print.Studio' }, 'all', 'open', '@print'));
});

test('example chat sorts clock times and yesterday in both directions', () => {
  const records = loadExampleConversations({ getItem: () => null, setItem: () => {} });
  const sample = records.filter(({ id }) => ['LT-002', 'LT-003', 'LT-008'].includes(id));
  const undated = { ...sample[0], id: 'undated', time: '' };
  const list = [...sample, undated];
  const ids = (rows) => rows.map(({ id }) => id);
  assert.deepEqual(ids(sortExampleConversations(list, 'recent')), ['LT-003', 'LT-008', 'LT-002', 'undated']);
  assert.deepEqual(ids(sortExampleConversations(list, 'oldest')), ['LT-002', 'LT-008', 'LT-003', 'undated']);
  assert.deepEqual(ids(list), ['LT-002', 'LT-008', 'LT-003', 'undated']);
});

test('chat example storage preserves saved replies, old state mappings and extra records', () => {
  const original = chatSeed[0];
  const saved = new Map([['fcj-chat', JSON.stringify([
    { id: original.id, channel: original.channel, status: 'snoozed', replies: ['saved reply'] },
    { id: 'custom-chat', channel: 'unknown', folder: '已结束' },
    { id: 'excluded-spam', channel: 'web', status: 'spam' },
    null,
  ])]]);
  const storage = { getItem: (key) => saved.get(key), setItem: (key, value) => saved.set(key, value) };
  const chats = loadExampleConversations(storage);
  assert.equal(chats[0].name, original.name);
  assert.equal(chats[0].status, 'pending');
  assert.deepEqual(chats[0].replies, ['saved reply']);
  assert.equal(chats.find(({ id }) => id === 'custom-chat').status, 'resolved');
  assert.equal(chats.find(({ id }) => id === 'excluded-spam').status, 'spam');
  assert.equal(saveExampleConversations(chats, storage), true);
  assert.deepEqual(loadExampleConversations(storage), chats);
  assert.ok(exampleChatHistory(chats[0]).length > 0);
  assert.equal(exampleChatVisitorSession(chats[0])?.presence, 'online');
});

test('unavailable or corrupt chat demo storage does not pretend to save updates', () => {
  const unavailable = {
    getItem() { throw new Error('blocked'); },
    setItem() { throw new Error('quota'); },
  };
  assert.equal(loadExampleConversations(unavailable).length, chatSeed.length);
  assert.equal(loadExampleConversations({ getItem: () => '{invalid' }).length, chatSeed.length);
  assert.equal(saveExampleConversations([], unavailable), false);
  assert.equal(exampleChatVisitorSession({ id: 'LT-001', channel: 'instagram' }), null);
});

test('avatar geometry is stable by normalized email and varies without changing theme colors', async () => {
  const { contactAvatarTone, contactAvatarGradient } = await import('../../app/frontend/src/components/common/contact-avatar.ts');
  assert.deepEqual(contactAvatarTone(' Person@Example.com '), contactAvatarTone('person@example.com'));
  assert.deepEqual(contactAvatarGradient(' Person@Example.com '), contactAvatarGradient('person@example.com'));
  const shapes = new Set(Array.from({ length: 100 }, (_, index) =>
    JSON.stringify(contactAvatarGradient(`person${index}@example.com`))));
  assert.equal(shapes.size, 100);
  for (const value of shapes) assert.ok(!value.includes('rgb'));
});

test('legacy chat statuses migrate without losing replies', () => {
  const replies = [{ text: 'Proof attached' }];
  assert.deepEqual(normalizeChat({ folder: '已结束', replies }), { status: 'resolved', channel: 'web', replies });
  assert.equal(normalizeChat({ folder: '接待中', status: 'pending' }).status, 'pending');
});
test('each demo channel and each sidebar status has matching conversations', () => {
  const records = chatSeed.map(normalizeChat);
  for (const id of ['web', 'instagram', 'facebook', 'wechat']) assert(records.some(x => x.channel === id));
  for (const state of Object.keys(chatStates)) assert(records.some(x => matchesChat(x, 'all', state, '')));
  assert.deepEqual(records.filter(x => matchesChat(x, 'instagram', 'pending', ' MAYA ')).map(x => x.id), ['LT-IG-02']);
  assert(!records.some(x => matchesChat(x, 'facebook', 'pending', 'Maya')));
});

test('chat tabs only reflect connected inbox channels and always contain All', () => {
  assert.deepEqual(chatTabsForConnectedChannels([]), ['全部渠道']);
  assert.deepEqual(chatTabsForConnectedChannels(['whatsapp', 'whatsapp', 'not-a-channel']), [
    '全部渠道', 'WhatsApp',
  ]);
  assert.deepEqual(chatTabsForConnectedChannels(['facebook', 'web']), [
    '全部渠道', '实时聊天', 'Facebook',
  ]);
  assert.equal(chatChannelForTab('WhatsApp'), 'whatsapp');
  assert.equal(chatChannelForTab('全部渠道'), 'all');
});

test('avatar tone is deterministic across views and uses different fixture identities', async () => {
  const { contactAvatarTone } = await import('../../app/frontend/src/components/common/contact-avatar.ts');
  const { chatIdentity } = await import('../../app/frontend/src/services/chat/chat-state.ts');
  const rows = chatSeed.map(normalizeChat);
  const tones = rows.map(x => contactAvatarTone(chatIdentity(x)).join('/'));
  assert.equal(new Set(tones).size, rows.length);
  assert.deepEqual(contactAvatarTone(chatIdentity(rows[0])), contactAvatarTone(chatIdentity({ ...rows[0], from: 'New name' })));
});
test('demo conversation precedes local replies and preserves legacy replies', async () => {
  const { chatMessages } = await import('../../app/frontend/src/services/chat/chat-state.ts');
  const { demoChatHistory } = await import('../../app/frontend/src/services/mock/chat-histories.ts');
  const record = { ...chatSeed[0], replies: ['legacy reply', { text: 'latest reply' }] };
  const rows = chatMessages(record, demoChatHistory(record.id));
  assert.deepEqual([...new Set(rows.map(x => x.day))], ['昨天', '今天', '日期未记录']);
  assert(rows.some(x => x.author === 'visitor' && x.id.startsWith('demo-')));
  assert.equal(rows.at(-2).text, 'legacy reply');
  assert.equal(rows.at(-1).text, 'latest reply');
});

test('read receipts require an explicit website recipient-read event', async () => {
  const { chatReadReceipt } = await import('../../app/frontend/src/services/chat/chat-state.ts');
  const marked = { author: 'operator', mockReadByVisitor: true };
  assert.equal(chatReadReceipt('web', marked), 'read');
  assert.equal(chatReadReceipt('web', { ...marked, mockReadByVisitor: false }), 'unread');
  assert.equal(chatReadReceipt('web', { author: 'operator' }), null);
  assert.equal(chatReadReceipt('web', { ...marked, author: 'visitor' }), null);
  for (const channel of ['instagram', 'facebook', 'wechat']) assert.equal(chatReadReceipt(channel, marked), null);
});

test('detailed chat time has Chinese month, day and 12-hour clock without inventing missing data', async () => {
  const { chatTime } = await import('../../app/frontend/src/lib/chat-time.ts');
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
  const { websiteVisitorSession } = await import('../../app/frontend/src/services/mock/chat-visitor-sessions.ts');
  assert(websiteVisitorSession({ id: 'LT-001', channel: 'web' })?.entryPage.endsWith('/handmade-paper'));
  assert.equal(websiteVisitorSession({ id: 'LT-001', channel: 'instagram' }), null);
  assert.equal(websiteVisitorSession({ id: 'LT-004', channel: 'web' }), null);
});

test('same-minute adjacent chat messages group without merging their content', async () => {
  const { groupChatMessages } = await import('../../app/frontend/src/features/chat/chat-grouping.ts');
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
    await import('../../app/frontend/src/features/chat/chat-attachments.ts');
  const file = { name: 'sample.png', type: 'image/png', size: maxChatFileBytes };
  assert.deepEqual(chatAttachmentSelection([], [file, file, file]), { valid: [file, file], rejected: 1 });
  assert.equal(chatAttachmentSelection([], [{ ...file, size: maxChatFileBytes + 1 }, { ...file, size: 0 }]).rejected, 2);
  assert.equal(chatAttachmentSelection([], Array(maxChatFiles + 1).fill({ ...file, size: 10 })).valid.length, maxChatFiles);
  assert.equal(canPreviewChatImage('image/svg+xml'), false);
  assert.equal(canPreviewChatImage('image/png'), true);
});

test('private chat notes stay separate from public replies and never get a read receipt', async () => {
  const { chatMessages, chatReadReceipt } = await import('../../app/frontend/src/services/chat/chat-state.ts');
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
  const { chatDayHeadings } = await import('../../app/frontend/src/features/chat/chat-grouping.ts');
  const groups = (...days) => days.map(day => [{ day }]);
  assert.deepEqual(chatDayHeadings(groups('今天', '今天')), [null, null]);
  assert.deepEqual(chatDayHeadings(groups('昨天', '今天', '今天')), ['昨天', '今天', null]);
  assert.deepEqual(chatDayHeadings(groups('12月8日', '昨天', '今天')), ['12月8日', '昨天', '今天']);
  assert.deepEqual(chatDayHeadings(groups('日期未记录', '今天')), ['日期未记录', null]);
});

test('conversation display numbers pad to four digits without truncation or changing IDs', async () => {
  const { formatChatConversationNumber } = await import('../../app/frontend/src/services/chat/chat-state.ts');
  assert.equal(formatChatConversationNumber(438), '#0438');
  assert.equal(formatChatConversationNumber(10000), '#10000');
  assert.equal(formatChatConversationNumber('10001'), '#10001');
  assert.equal(formatChatConversationNumber('LT-001'), '');
  assert.equal(formatChatConversationNumber(undefined), '');
  assert.equal(chatSeed.find(x => x.id === 'LT-001')?.displayNumber, 438);
  assert.equal(new Set(chatSeed.map(x => x.displayNumber)).size, chatSeed.length);
});
