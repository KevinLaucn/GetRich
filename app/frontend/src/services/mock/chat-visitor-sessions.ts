import type { WebsiteVisitorSession } from '../chat/contact-context.ts';
export type { WebsiteVisitorSession } from '../chat/contact-context.ts';

// Seeded website-widget session metadata. Never infer a visitor's attributes
// from the operator's browser or from social messages.
const sessions: Record<string, WebsiteVisitorSession> = {
  'LT-001': {
    presence: 'online',
    startedAt: '2026-12-11T16:05:00+08:00',
    language: '简体中文（zh-CN）',
    entryPage: 'https://shop.example/products/handmade-paper',
    browser: 'Chrome',
    os: 'Windows',
    visits: [
      { title: '手工纸系列', url: 'https://shop.example/products/handmade-paper', visitedAt: '2026-12-11T16:01:00+08:00' },
      { title: '活版印刷', url: 'https://shop.example/pages/letterpress', visitedAt: '2026-12-11T16:03:00+08:00' },
      { title: '纸张样品包', url: 'https://shop.example/products/paper-samples', visitedAt: '2026-12-11T16:05:00+08:00' },
    ],
  },
  'LT-003': {
    presence: 'offline',
    startedAt: '2026-12-12T12:40:00+08:00',
    language: '简体中文（zh-CN）',
    entryPage: 'https://shop.example/products/foil-business-cards',
    browser: 'Safari',
    os: 'macOS',
    visits: [
      { title: '烫金名片', url: 'https://shop.example/products/foil-business-cards', visitedAt: '2026-12-12T12:35:00+08:00' },
      { title: '工艺定制', url: 'https://shop.example/pages/customization', visitedAt: '2026-12-12T12:38:00+08:00' },
    ],
  },
  'LT-006': {
    presence: 'online',
    startedAt: '2026-12-12T10:32:00+08:00',
    language: '英语（en-AU）',
    entryPage: 'https://shop.example/pages/shipping',
    browser: 'Firefox',
    os: 'Android',
    visits: [
      { title: '配送时效', url: 'https://shop.example/pages/shipping', visitedAt: '2026-12-12T10:30:00+08:00' },
    ],
  },
  'LT-008': {
    presence: 'online',
    startedAt: '2026-12-28T10:30:00+08:00',
    language: '简体中文（zh-CN）',
    entryPage: 'https://shop.example/collections/catalogs',
    browser: 'Safari',
    os: 'iOS',
    visits: [
      { title: '画册印刷', url: 'https://shop.example/collections/catalogs', visitedAt: '2026-12-28T10:17:00+08:00' },
      { title: '哑粉纸色卡', url: 'https://shop.example/products/matte-paper', visitedAt: '2026-12-28T10:21:00+08:00' },
      { title: '画册打样', url: 'https://shop.example/products/catalog-proof', visitedAt: '2026-12-28T10:26:00+08:00' },
      { title: '配送时效', url: 'https://shop.example/pages/shipping', visitedAt: '2026-12-28T10:29:00+08:00' },
    ],
  },
};

export function websiteVisitorSession(
  conversation?: { id?: string; channel?: string; live?: boolean } | null,
): WebsiteVisitorSession | null {
  const { id, channel, live } = conversation ?? {};
  return !live && channel === 'web' && typeof id === 'string' && Object.hasOwn(sessions, id)
    ? sessions[id]
    : null;
}
