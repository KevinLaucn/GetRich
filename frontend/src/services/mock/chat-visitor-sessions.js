// Seeded website-widget session metadata. Never infer a visitor's attributes
// from the operator's browser or from social messages.
const sessions = {
  'LT-001': {
    presence: 'online',
    startedAt: '2026-12-11T16:05:00+08:00',
    language: '简体中文（zh-CN）',
    entryPage: 'https://shop.example/products/handmade-paper',
    browser: 'Chrome',
    os: 'Windows',
  },
  'LT-003': {
    presence: 'offline',
    startedAt: '2026-12-12T12:40:00+08:00',
    language: '简体中文（zh-CN）',
    entryPage: 'https://shop.example/products/foil-business-cards',
    browser: 'Safari',
    os: 'macOS',
  },
  'LT-006': {
    presence: 'online',
    startedAt: '2026-12-12T10:32:00+08:00',
    language: '英语（en-AU）',
    entryPage: 'https://shop.example/pages/shipping',
    browser: 'Firefox',
    os: 'Android',
  },
};

export function websiteVisitorSession(conversation) {
  const { id, channel } = conversation ?? {};
  return channel === 'web' && Object.hasOwn(sessions, id) ? sessions[id] : null;
}
