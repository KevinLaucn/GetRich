import { people } from './demo-records.ts';
import { withContactExample } from './mock/contact-directory.ts';
import { usesEmptyData, usesExampleData } from '../config/data-source.ts';

import type { CrmClassificationDto } from '../generated/api/types.gen';

export type CrmClassificationItem = Pick<
  CrmClassificationDto,
  'id' | 'name' | 'integration' | 'accounts' | 'inactive' | 'readOnly'
> & { code?: string };

export interface CrmBulkChoiceOption {
  id?: string;
  value?: string;
  label?: string;
  name?: string;
}

export interface CrmChannelIdentity {
  id: string;
  contactId: string;
  channel: string;
  identityScope: string;
  integrationAccountId: string;
  externalValue: string;
  displayName?: string;
  isPrimary: boolean;
  linkSource: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface CrmRecord {
  id: string;
  isChannelProfile?: boolean;
  externalRef?: string;
  type: 'contact' | 'company';
  name: string;
  status: string;
  contact?: string;
  channel?: string;
  company?: string;
  companyId?: string | null;
  sourceId: string;
  levelId?: string | null;
  level?: string;
  note?: string;
  owner?: string | null;
  regionLabel?: string;
  starred?: boolean;
  hasPendingTask?: boolean;
  orderCount?: number;
  sales?: string | number;
  salesAmount?: string;
  salesCurrency?: string;
  lastContact?: string;
  lastContactAt?: string;
  contactCount?: number;
  identities?: CrmChannelIdentity[];
  createdAt?: string;
  updatedAt?: string;
  crmSource?: string;
  [key: string]: unknown;
}

export interface CrmDataSnapshot {
  sources: CrmClassificationItem[];
  levels: CrmClassificationItem[];
  contacts: CrmRecord[];
  companies: CrmRecord[];
}

export const defaultSources: CrmClassificationItem[] = [
  { id: 'etsy', name: 'ETSY' },
  { id: 'site', name: '独立站' },
  { id: 'pool', name: '公海' },
  { id: 'instagram', name: 'INS' },
  { id: 'whatsapp', name: 'WhatsApp' },
  { id: 'email', name: '邮件' },
];
const sourceByChannel: Record<string, string> = { Etsy: 'etsy', 独立站: 'site', 邮件: 'email' };
const initial: CrmDataSnapshot = withContactExample({
  sources: defaultSources,
  levels: [],
  contacts: people.map((person) => ({
    ...person,
    type: 'contact',
    sourceId: sourceByChannel[person.channel] ?? 'site',
    companyId: `company-${person.id}`,
  })),
  companies: people.map((person) => ({
    ...person,
    id: `company-${person.id}`,
    type: 'company',
    sourceId: sourceByChannel[person.channel] ?? 'site',
  })),
});
const exampleKey = 'fcj-crm-v1'; // Keep existing example edits intact.
const emptyCRM: CrmDataSnapshot = Object.freeze({
  sources: [],
  levels: [],
  contacts: [],
  companies: [],
});
const snapshots = new Map<string, CrmDataSnapshot>();
const listeners = new Set<() => void>();

type DataProfileArg = Parameters<typeof usesEmptyData>[0];

export function crmStorageKey(profile: DataProfileArg, accountEmail: string): string | null {
  if (usesEmptyData(profile)) return null;
  return usesExampleData(profile)
    ? exampleKey
    : `fcj-crm-live-v1:${encodeURIComponent(accountEmail.trim().toLowerCase())}`;
}

export function readCRM(key: string | null = exampleKey): CrmDataSnapshot {
  if (key === null) return emptyCRM;
  const cached = snapshots.get(key);
  if (cached) return cached;
  let snapshot: CrmDataSnapshot = key === exampleKey ? initial : emptyCRM;
  try {
    const raw = localStorage.getItem(key);
    const saved: unknown = raw ? JSON.parse(raw) : null;
    if (
      saved &&
      typeof saved === 'object' &&
      'sources' in saved &&
      'contacts' in saved &&
      'companies' in saved &&
      Array.isArray(saved.sources) &&
      Array.isArray(saved.contacts) &&
      Array.isArray(saved.companies)
    ) {
      const parsed = saved as Partial<CrmDataSnapshot>;
      snapshot = {
        sources: parsed.sources ?? [],
        contacts: parsed.contacts ?? [],
        companies: parsed.companies ?? [],
        levels: Array.isArray(parsed.levels) ? parsed.levels : [],
      };
      // Only upgrade the original demo directory. An explicitly deleted example stays deleted.
      if (key === exampleKey && !('contactExampleVersion' in saved) &&
          snapshot.contacts.some(record => people.some(person => person.id === record.id))) {
        snapshot = withContactExample(snapshot);
      }
    }
  } catch {
    // Fall back only within this source, never to examples in real mode.
  }
  snapshots.set(key, snapshot);
  return snapshot;
}
function refreshCRMFromOtherTab(event: StorageEvent) {
  if (event.storageArea !== localStorage) return;
  if (event.key === null) snapshots.clear();
  else if (!snapshots.delete(event.key)) return;
  listeners.forEach((listener) => listener());
}

export const subscribeCRM = (listener: () => void): (() => void) => {
  if (!listeners.size) globalThis.addEventListener?.('storage', refreshCRMFromOtherTab);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) globalThis.removeEventListener?.('storage', refreshCRMFromOtherTab);
  };
};
export function saveCRM(next: CrmDataSnapshot, key: string | null = exampleKey): void {
  if (key === null) throw new Error('空状态不保存业务记录');
  localStorage.setItem(key, JSON.stringify(key === exampleKey ? { ...next, contactExampleVersion: 1 } : next));
  snapshots.set(key, next);
  listeners.forEach((listener) => listener());
}
export function sourceName(crm: CrmDataSnapshot, id: string): string {
  return crm.sources.find((source) => source.id === id)?.name ?? '未设置';
}
export function validateSourceName(
  sources: ReadonlyArray<CrmClassificationItem>,
  name: string,
  id?: string,
): string {
  const value = name.trim();
  if (!value) return '请输入来源名称';
  if (
    value === '所有来源' ||
    sources.some((source) => source.id !== id && source.name.toLowerCase() === value.toLowerCase())
  )
    return '来源名称已存在';
  return '';
}
export function sourceInUse(crm: CrmDataSnapshot, id: string): boolean {
  return [...crm.contacts, ...crm.companies].some((record) => record.sourceId === id);
}
export function validateLevelName(
  levels: ReadonlyArray<CrmClassificationItem>,
  name: string,
  id?: string,
): string {
  const value = name.trim();
  if (!value) return '请输入等级名称';
  if (
    value === '未设置' ||
    levels.some((level) => level.id !== id && level.name.toLowerCase() === value.toLowerCase())
  )
    return '等级名称已存在';
  return '';
}
export function levelInUse(crm: CrmDataSnapshot, id: string): boolean {
  return [...crm.contacts, ...crm.companies].some((record) => record.levelId === id);
}
export function replaceCRMClassification(
  crm: CrmDataSnapshot,
  key: 'sources' | 'levels',
  items: ReadonlyArray<CrmClassificationItem>,
): CrmDataSnapshot {
  const validate = key === 'sources' ? validateSourceName : key === 'levels' ? validateLevelName : null;
  if (!validate) throw new Error('不支持此分类');
  const inUse = key === 'sources' ? sourceInUse : levelInUse;
  const ids = new Set(items.map(({ id }) => id));
  if (ids.size !== items.length) throw new Error('分类编号重复');
  if (crm[key].some(({ id }) => !ids.has(id) && inUse(crm, id)))
    throw new Error('分类仍有客户使用，不能删除');
  const next = items.map(({ id, name }) => ({ id, name: name.trim() }));
  for (const { id, name } of next) {
    const error = validate(next, name, id);
    if (error) throw new Error(error);
  }
  return { ...crm, [key]: next };
}
export function patchCRMRecords(
  crm: CrmDataSnapshot,
  type: 'contact' | 'company',
  ids: ReadonlyArray<string>,
  field: 'sourceId' | 'levelId' | 'owner',
  value: string | null,
  ownerOptions: ReadonlyArray<CrmBulkChoiceOption> = [],
): CrmDataSnapshot {
  if (!['contact', 'company'].includes(type)) throw new Error('客户类型无效');
  const choices: ReadonlyArray<CrmBulkChoiceOption> | null =
    field === 'sourceId'
      ? crm.sources
      : field === 'levelId'
        ? crm.levels
        : field === 'owner'
          ? ownerOptions
          : null;
  if (!choices) throw new Error('不支持此批量操作');
  if (value !== null && !choices.some((item) => (item.id ?? item.value) === value))
    throw new Error('所选配置已不存在，请重新选择');
  if (field === 'sourceId' && value === null) throw new Error('请选择来源');
  const collection = type === 'company' ? 'companies' : 'contacts';
  const selected = new Set(ids);
  return {
    ...crm,
    [collection]: crm[collection].map((row) =>
      selected.has(row.id) ? { ...row, [field]: value } : row,
    ),
  };
}
export function crmRows(crm: CrmDataSnapshot, type: 'contact' | 'company'): CrmRecord[] {
  const companyNames = new Map<string, string>();
  const contactCounts = new Map<string, number>();
  if (type === 'contact') {
    for (const { id, name } of crm.companies) {
      if (!companyNames.has(id)) companyNames.set(id, name);
    }
  } else {
    for (const { companyId } of crm.contacts) {
      if (companyId != null) contactCounts.set(companyId, (contactCounts.get(companyId) ?? 0) + 1);
    }
  }
  return (type === 'company' ? crm.companies : crm.contacts).map((record) => ({
    ...record,
    channel: sourceName(crm, record.sourceId),
    level: record.levelId
      ? crm.levels?.find((level) => level.id === record.levelId)?.name
      : record.levelId === null
        ? undefined
        : record.level,
    company:
      type === 'company'
        ? record.name
        : record.companyId == null ? undefined : companyNames.get(record.companyId),
    contactCount: type === 'company' ? (contactCounts.get(record.id) ?? 0) : undefined,
  }));
}

export function normalizeChannelKey(channel: string): string {
  const key = channel.trim().toLowerCase();
  if (key === '邮件' || key === 'mail' || key === 'email') return 'email';
  if (key === '独立站' || key === 'website' || key === 'site' || key === 'web') return 'web';
  if (key === 'ins' || key === 'instagram') return 'instagram';
  if (key === 'whatsapp') return 'whatsapp';
  if (key === 'facebook' || key === 'fb') return 'facebook';
  if (key === 'etsy') return 'etsy';
  if (key === '微信' || key === 'wechat') return 'wechat';
  return key || 'web';
}

export function contactIdentitiesForRecord(record: CrmRecord): CrmChannelIdentity[] {
  if (Array.isArray(record.identities) && record.identities.length > 0) {
    return record.identities;
  }
  const rawContact = typeof record.contact === 'string' ? record.contact.trim() : '';
  if (!rawContact) return [];
  const inferred = rawContact.includes('@') && !rawContact.startsWith('@')
    ? 'email'
    : rawContact.startsWith('@')
      ? 'instagram'
      : /\d{7,}/.test(rawContact.replace(/\D/g, ''))
        ? 'whatsapp'
        : normalizeChannelKey(String(record.channel ?? 'web'));
  return [
    {
      id: `derived-${record.id}-${inferred}`,
      contactId: record.id,
      channel: inferred,
      identityScope: '',
      integrationAccountId: '',
      externalValue: rawContact,
      isPrimary: true,
      linkSource: 'derived',
    },
  ];
}
