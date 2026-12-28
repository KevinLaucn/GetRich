import { dayAt } from '../../lib/local-date.ts';
import type { CrmDataSnapshot, CrmRecord } from '../crm-browser-store.ts';

const id = 'demo-chnprint';
const email = 'chnprint@studio.example';
const handles = [
  ['email', email],
  ['instagram', 'chnprint.studio'],
  ['wechat', 'chnprint_demo'],
  ['whatsapp', '+12025550142'],
  ['web', 'visitor-chnprint'],
] as const;

export function withContactExample(snapshot: CrmDataSnapshot): CrmDataSnapshot {
  const companyId = 'demo-chnprint-company';
  if (
    !snapshot.sources.some((source) => source.id === 'email') ||
    snapshot.companies.some((company) => company.id === companyId) ||
    snapshot.contacts.some(
      (record) =>
        record.id === id ||
        record.contact?.toLowerCase() === email ||
        record.identities?.some((item) =>
          handles.some(
            ([channel, value]) => item.channel === channel && item.externalValue === value,
          ),
        ),
    )
  )
    return snapshot;
  const level = snapshot.levels.find(
    (item) => item.name === '重点客户' || item.id === 'demo-priority',
  ) ?? { id: 'demo-priority', name: '重点客户' };
  const company: CrmRecord = {
    id: companyId,
    type: 'company',
    name: '青禾印务',
    sourceId: 'email',
    status: '合作中',
    owner: '林夏',
    regionLabel: '上海',
    levelId: level.id,
    createdAt: '2026-02-03T09:30:00+08:00',
    lastContactAt: dayAt(Date.now(), 0) + 'T10:33:00',
    orderCount: 6,
    salesAmount: '12680',
    salesCurrency: 'CNY',
  };
  const contact: CrmRecord = {
    ...company,
    id,
    type: 'contact',
    name: 'ChnPrint Studio',
    companyId,
    contact: email,
    externalRef: 'KH-0451',
    note: '优先用邮件沟通。寄纸样前先发一张自然光下的对比图。',
    starred: true,
    identities: handles.map(([channel, externalValue]) => ({
      id: id + '-' + channel,
      contactId: id,
      channel,
      externalValue,
      identityScope: '',
      integrationAccountId: '',
      isPrimary: channel === 'email',
      linkSource: 'manual',
    })),
  };
  return {
    ...snapshot,
    contacts: [contact, ...snapshot.contacts],
    companies: [company, ...snapshot.companies],
    levels: snapshot.levels.includes(level) ? snapshot.levels : [...snapshot.levels, level],
  };
}
